// Package mail delivers localized messages through a configured SMTP relay.
package mail

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/smtp"
	"os"
	"strconv"
	"strings"
	"time"

	"golang.org/x/net/idna"
)

// Mode selects the SMTP connection security.
type Mode string

const (
	// ImplicitTLS negotiates TLS before exchanging any SMTP commands.
	ImplicitTLS Mode = "tls"
	// StartTLS requires a verified TLS upgrade before authentication or delivery.
	StartTLS Mode = "starttls"
	// Mailpit permits unauthenticated plaintext SMTP in local development.
	Mailpit Mode = "mailpit"
)

const defaultTimeout = 10 * time.Second

// The Compose backend connects to Mailpit through this service address.
const composeMailpitAddr = "mailpit:1025"

// Config contains the connection settings and the bare sender address.
// Username and Password are optional together and require TLS.
type Config struct {
	Addr     string
	Mode     Mode
	From     string
	Username string
	Password string
	Timeout  time.Duration // Zero uses the default for the whole send.
}

// SMTP sends one message per connection. It can be shared by concurrent callers.
type SMTP struct {
	config    Config
	host      string
	tlsConfig *tls.Config
}

// NewSMTP validates the settings without connecting to the relay.
func NewSMTP(config Config) (*SMTP, error) {
	host, port, err := net.SplitHostPort(config.Addr)
	portNumber, portErr := strconv.ParseUint(port, 10, 16)
	if err != nil || portErr != nil || portNumber == 0 || host == "" ||
		strings.ContainsAny(host, " /@?#\\\t\r\n") || hasControl(host) {
		return nil, errors.New("invalid SMTP host or port")
	}
	if !ValidAddress(config.From) {
		return nil, errors.New("invalid SMTP sender address")
	}
	if config.Timeout < 0 {
		return nil, errors.New("invalid SMTP timeout")
	}
	if config.Timeout == 0 {
		config.Timeout = defaultTimeout
	}
	if (config.Username == "") != (config.Password == "") ||
		strings.ContainsRune(config.Username, 0) || strings.ContainsRune(config.Password, 0) {
		return nil, errors.New("invalid SMTP credentials")
	}

	switch config.Mode {
	case ImplicitTLS, StartTLS:
	case Mailpit:
		if config.Username != "" {
			return nil, errors.New("SMTP credentials require TLS")
		}
		if host != "localhost" && config.Addr != composeMailpitAddr && !net.ParseIP(host).IsLoopback() {
			return nil, errors.New("plaintext SMTP requires a local Mailpit address")
		}
	default:
		return nil, errors.New("invalid SMTP mode")
	}

	return &SMTP{
		config: config,
		host:   host,
		tlsConfig: &tls.Config{
			ServerName: host,
			MinVersion: tls.VersionTLS12,
		},
	}, nil
}

// Send delivers the rendered message and returns once the relay has accepted it
// and the connection is closed. Errors describe the stage without containing any
// addresses, credentials, SMTP reply text or message content.
func (s *SMTP) Send(ctx context.Context, message Message) error {
	ctx, cancel := context.WithTimeout(ctx, s.config.Timeout)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return err
	}
	message.To = wireAddress(message.To)
	payload, err := render(s.config.From, message, time.Now())
	if err != nil {
		return err
	}

	var dialer net.Dialer
	raw, err := dialer.DialContext(ctx, "tcp", s.config.Addr)
	if err != nil {
		return deliveryError(ctx, err, errors.New("SMTP connection failed"))
	}
	defer func() { _ = raw.Close() }()
	stop := context.AfterFunc(ctx, func() { _ = raw.Close() })
	defer stop()
	deadline, _ := ctx.Deadline()
	if err := raw.SetDeadline(deadline); err != nil {
		return deliveryError(ctx, err, errors.New("SMTP connection failed"))
	}

	conn := raw
	if s.config.Mode == Mailpit {
		peer, ok := raw.RemoteAddr().(*net.TCPAddr)
		localPeer := ok && (peer.IP.IsLoopback() || (s.config.Addr == composeMailpitAddr && peer.IP.IsPrivate()))
		if !localPeer {
			return errors.New("plaintext SMTP requires a local Mailpit peer")
		}
	}
	if s.config.Mode == ImplicitTLS {
		secured := tls.Client(raw, s.tlsConfig)
		if err := secured.HandshakeContext(ctx); err != nil {
			return deliveryError(ctx, err, errors.New("SMTP TLS handshake failed"))
		}
		conn = secured
	}
	client, err := smtp.NewClient(conn, s.host)
	if err != nil {
		return deliveryError(ctx, err, errors.New("SMTP greeting failed"))
	}
	if s.config.Mode == StartTLS {
		if supported, _ := client.Extension("STARTTLS"); !supported {
			return deliveryError(ctx, nil, errors.New("SMTP server does not offer STARTTLS"))
		}
		if err := client.StartTLS(s.tlsConfig); err != nil {
			return deliveryError(ctx, err, errors.New("SMTP TLS upgrade failed"))
		}
	}
	if s.config.Username != "" {
		supported, mechanisms := client.Extension("AUTH")
		if !supported || !strings.Contains(" "+strings.ToUpper(mechanisms)+" ", " PLAIN ") {
			return deliveryError(ctx, nil, errors.New("SMTP server does not offer AUTH PLAIN"))
		}
		auth := smtp.PlainAuth("", s.config.Username, s.config.Password, s.host)
		if err := client.Auth(auth); err != nil {
			return deliveryError(ctx, err, errors.New("SMTP authentication failed"))
		}
	}

	return s.deliver(ctx, client, message.To, payload)
}

func (s *SMTP) deliver(ctx context.Context, client *smtp.Client, to string, payload []byte) error {
	if !isASCII(s.config.From) || !isASCII(to) {
		if supported, _ := client.Extension("SMTPUTF8"); !supported {
			return deliveryError(ctx, nil, errors.New("SMTP server does not offer SMTPUTF8"))
		}
	}
	if err := client.Mail(s.config.From); err != nil {
		return deliveryError(ctx, err, errors.New("SMTP sender rejected"))
	}
	if err := client.Rcpt(to); err != nil {
		return deliveryError(ctx, err, errors.New("SMTP recipient rejected"))
	}
	data, err := client.Data()
	if err != nil {
		return deliveryError(ctx, err, errors.New("SMTP DATA rejected"))
	}
	if _, err := data.Write(payload); err != nil {
		return deliveryError(ctx, err, errors.New("SMTP message write failed"))
	}
	if err := data.Close(); err != nil {
		return deliveryError(ctx, err, errors.New("SMTP message acceptance failed"))
	}
	// DATA was accepted. A lost QUIT reply must not turn this into a failed send.
	_ = client.Quit()
	return nil
}

func deliveryError(ctx context.Context, err, fallback error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if errors.Is(err, os.ErrDeadlineExceeded) {
		return context.DeadlineExceeded
	}
	// A relay may echo addresses or even credentials in any SMTP response.
	return fallback
}

// wireAddress is the address as it travels: its domain in the ASCII
// (punycode) spelling, so that a mailbox whose name is ASCII and whose domain
// is not, stored in its Unicode spelling, still goes through a relay that
// does not offer SMTPUTF8. An address whose domain has no ASCII spelling is
// left as it is, and refused later.
func wireAddress(address string) string {
	at := strings.LastIndexByte(address, '@')
	if at < 0 || isASCII(address[at+1:]) {
		return address
	}
	domain, err := idna.Lookup.ToASCII(address[at+1:])
	if err != nil {
		return address
	}
	return address[:at+1] + domain
}
