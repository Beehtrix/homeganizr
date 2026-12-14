package mail

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/textproto"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

const from = "sender@example.test"

var example = Message{To: "recipient@example.test", Subject: "Confirmez votre adresse", Text: "Votre lien de confirmation."}

func TestSend(t *testing.T) {
	certificate, roots := testCertificate(t)
	for _, mode := range []Mode{Mailpit, ImplicitTLS, StartTLS} {
		t.Run(string(mode), func(t *testing.T) {
			config := Config{Mode: mode, From: from}
			if mode != Mailpit {
				config.Username, config.Password = "test-user", "test-password"
			}

			addr := fakeServer(t, func(conn net.Conn) error {
				if mode == ImplicitTLS {
					conn = tls.Server(conn, certificate)
				}
				wire := bufio.NewReadWriter(bufio.NewReader(conn), bufio.NewWriter(conn))
				if err := reply(wire, "220 test relay\r\n"); err != nil {
					return err
				}
				if mode == StartTLS {
					if err := exchange(wire, "EHLO localhost", "250-test relay\r\n250 STARTTLS\r\n"); err != nil {
						return err
					}
					if err := exchange(wire, "STARTTLS", "220 begin TLS\r\n"); err != nil {
						return err
					}
					conn = tls.Server(conn, certificate)
					wire = bufio.NewReadWriter(bufio.NewReader(conn), bufio.NewWriter(conn))
				}

				if mode == Mailpit {
					if err := exchange(wire, "EHLO localhost", "250 test relay\r\n"); err != nil {
						return err
					}
				} else {
					if err := exchange(wire, "EHLO localhost", "250-test relay\r\n250 AUTH PLAIN\r\n"); err != nil {
						return err
					}
					credentials := base64.StdEncoding.EncodeToString([]byte("\x00" + config.Username + "\x00" + config.Password))
					if err := exchange(wire, "AUTH PLAIN "+credentials, "235 authenticated\r\n"); err != nil {
						return err
					}
				}

				if err := exchange(wire, "MAIL FROM:<"+from+">", "250 accepted\r\n"); err != nil {
					return err
				}
				if err := exchange(wire, "RCPT TO:<"+example.To+">", "250 accepted\r\n"); err != nil {
					return err
				}
				if err := exchange(wire, "DATA", "354 send message\r\n"); err != nil {
					return err
				}
				payload, err := textproto.NewReader(wire.Reader).ReadDotBytes()
				if err != nil {
					return err
				}
				if !strings.Contains(string(payload), "multipart/alternative;") || !strings.Contains(string(payload), example.Text) {
					return errors.New("missing multipart message content")
				}
				if err := reply(wire, "250 accepted\r\n"); err != nil {
					return err
				}
				// Simulate a lost QUIT reply after acceptance.
				return exchange(wire, "QUIT", "")
			})

			config.Addr = addr
			sender, err := NewSMTP(config)
			require.NoError(t, err)
			sender.tlsConfig.RootCAs = roots
			require.NoError(t, sender.Send(context.Background(), example))
		})
	}
}

func TestStartTLSRequiresUpgrade(t *testing.T) {
	addr := fakeServer(t, func(conn net.Conn) error {
		wire := bufio.NewReadWriter(bufio.NewReader(conn), bufio.NewWriter(conn))
		if err := reply(wire, "220 test relay\r\n"); err != nil {
			return err
		}
		if err := exchange(wire, "EHLO localhost", "250-test relay\r\n250 AUTH PLAIN\r\n"); err != nil {
			return err
		}
		return expectEOF(wire.Reader)
	})
	sender, err := NewSMTP(Config{Addr: addr, From: from, Mode: StartTLS, Username: "test-user", Password: "test-password"})
	require.NoError(t, err)
	require.EqualError(t, sender.Send(context.Background(), example), "SMTP server does not offer STARTTLS")
}

func TestSendRejectsUntrustedCertificate(t *testing.T) {
	certificate, _ := testCertificate(t)
	addr := fakeServer(t, func(conn net.Conn) error {
		if err := tls.Server(conn, certificate).HandshakeContext(t.Context()); err == nil {
			return errors.New("client accepted an untrusted certificate")
		}
		return nil
	})
	sender, err := NewSMTP(Config{Addr: addr, From: from, Mode: ImplicitTLS})
	require.NoError(t, err)
	require.EqualError(t, sender.Send(context.Background(), example), "SMTP TLS handshake failed")
}

func TestSendRequiresSMTPUTF8ForUnicodeMailbox(t *testing.T) {
	addr := fakeServer(t, func(conn net.Conn) error {
		wire := bufio.NewReadWriter(bufio.NewReader(conn), bufio.NewWriter(conn))
		if err := reply(wire, "220 test relay\r\n"); err != nil {
			return err
		}
		if err := exchange(wire, "EHLO localhost", "250 test relay\r\n"); err != nil {
			return err
		}
		return expectEOF(wire.Reader)
	})
	sender, err := NewSMTP(Config{Addr: addr, From: from, Mode: Mailpit})
	require.NoError(t, err)
	message := example
	message.To = "exémple@example.test"
	require.EqualError(t, sender.Send(context.Background(), message), "SMTP server does not offer SMTPUTF8")
}

// A mailbox stored with a Unicode domain and an ASCII name travels with the
// ASCII spelling of its domain, in the envelope and in the To header, and so
// needs no SMTPUTF8 from the relay.
func TestAUnicodeDomainTravelsInItsASCIISpelling(t *testing.T) {
	addr := fakeServer(t, func(conn net.Conn) error {
		wire := bufio.NewReadWriter(bufio.NewReader(conn), bufio.NewWriter(conn))
		if err := reply(wire, "220 test relay\r\n"); err != nil {
			return err
		}
		if err := exchange(wire, "EHLO localhost", "250 test relay\r\n"); err != nil {
			return err
		}
		if err := exchange(wire, "MAIL FROM:<"+from+">", "250 accepted\r\n"); err != nil {
			return err
		}
		if err := exchange(wire, "RCPT TO:<kim@xn--bcher-kva.de>", "250 accepted\r\n"); err != nil {
			return err
		}
		if err := exchange(wire, "DATA", "354 send message\r\n"); err != nil {
			return err
		}
		payload, err := textproto.NewReader(wire.Reader).ReadDotBytes()
		if err != nil {
			return err
		}
		if !strings.Contains(string(payload), "To: <kim@xn--bcher-kva.de>") {
			return errors.New("the To header is not in the ASCII spelling")
		}
		if err := reply(wire, "250 accepted\r\n"); err != nil {
			return err
		}
		return exchange(wire, "QUIT", "")
	})
	sender, err := NewSMTP(Config{Addr: addr, From: from, Mode: Mailpit})
	require.NoError(t, err)
	message := example
	message.To = "kim@bücher.de"
	require.NoError(t, sender.Send(context.Background(), message))
}

func TestSMTPReplyIsRedacted(t *testing.T) {
	addr := fakeServer(t, func(conn net.Conn) error {
		wire := bufio.NewReadWriter(bufio.NewReader(conn), bufio.NewWriter(conn))
		if err := reply(wire, "220 test relay\r\n"); err != nil {
			return err
		}
		if err := exchange(wire, "EHLO localhost", "250 test relay\r\n"); err != nil {
			return err
		}
		if err := exchange(wire, "MAIL FROM:<"+from+">", "250 accepted\r\n"); err != nil {
			return err
		}
		return exchange(wire, "RCPT TO:<"+example.To+">", "550 refused "+example.To+"\r\n")
	})
	sender, err := NewSMTP(Config{Addr: addr, From: from, Mode: Mailpit})
	require.NoError(t, err)
	require.EqualError(t, sender.Send(context.Background(), example), "SMTP recipient rejected")
}

func TestSendCancellationAndDeadline(t *testing.T) {
	t.Run("cancellation", func(t *testing.T) {
		connected := make(chan struct{})
		addr := fakeServer(t, func(conn net.Conn) error {
			close(connected)
			return expectEOF(bufio.NewReader(conn))
		})
		sender, err := NewSMTP(Config{Addr: addr, From: from, Mode: Mailpit})
		require.NoError(t, err)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		result := make(chan error, 1)
		go func() { result <- sender.Send(ctx, example) }()

		select {
		case <-connected:
		case <-time.After(3 * time.Second):
			t.Fatal("sender did not connect")
		}
		cancel()
		select {
		case err := <-result:
			require.ErrorIs(t, err, context.Canceled)
		case <-time.After(3 * time.Second):
			t.Fatal("sender did not stop on cancellation")
		}
	})

	t.Run("SMTP timeout", func(t *testing.T) {
		addr := fakeServer(t, func(conn net.Conn) error { return expectEOF(bufio.NewReader(conn)) })
		sender, err := NewSMTP(Config{Addr: addr, From: from, Mode: Mailpit, Timeout: 150 * time.Millisecond})
		require.NoError(t, err)
		require.ErrorIs(t, sender.Send(context.Background(), example), context.DeadlineExceeded)
	})
}

func TestSMTPConfiguration(t *testing.T) {
	for _, tc := range []struct {
		name string
		edit func(*Config)
		want string
	}{
		{"missing port", func(c *Config) { c.Addr = "localhost" }, "invalid SMTP host or port"},
		{"zero port", func(c *Config) { c.Addr = "localhost:0" }, "invalid SMTP host or port"},
		{"invalid mode", func(c *Config) { c.Mode = "" }, "invalid SMTP mode"},
		{"remote plaintext", func(c *Config) { c.Addr = "smtp.example.test:25" }, "plaintext SMTP requires a local Mailpit address"},
		{"negative timeout", func(c *Config) { c.Timeout = -time.Second }, "invalid SMTP timeout"},
		{"sender injection", func(c *Config) { c.From = from + "\r\nBcc: " + example.To }, "invalid SMTP sender address"},
		{"partial credentials", func(c *Config) { c.Username = "test-user" }, "invalid SMTP credentials"},
		{"plaintext credentials", func(c *Config) { c.Username, c.Password = "test-user", "test-password" }, "SMTP credentials require TLS"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			config := Config{Addr: "localhost:1025", From: from, Mode: Mailpit}
			tc.edit(&config)
			_, err := NewSMTP(config)
			require.EqualError(t, err, tc.want)
		})
	}
}

func fakeServer(t *testing.T, serve func(net.Conn) error) string {
	t.Helper()
	var listen net.ListenConfig
	listener, err := listen.Listen(t.Context(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	result := make(chan error, 1)
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			result <- err
			return
		}
		defer func() { _ = conn.Close() }()
		if err := conn.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
			result <- err
			return
		}
		result <- serve(conn)
	}()
	t.Cleanup(func() {
		_ = listener.Close()
		require.NoError(t, <-result)
	})
	return listener.Addr().String()
}

func reply(wire *bufio.ReadWriter, response string) error {
	if _, err := wire.WriteString(response); err != nil {
		return err
	}
	return wire.Flush()
}

func exchange(wire *bufio.ReadWriter, command, response string) error {
	line, err := wire.ReadString('\n')
	if err != nil {
		return err
	}
	if line != command+"\r\n" {
		verb, _, _ := strings.Cut(command, " ")
		return fmt.Errorf("unexpected SMTP command while expecting %s", verb)
	}
	return reply(wire, response)
}

func expectEOF(reader *bufio.Reader) error {
	if _, err := reader.ReadByte(); !errors.Is(err, io.EOF) {
		return errors.New("expected client to close the connection without sending more SMTP commands")
	}
	return nil
}

func testCertificate(t *testing.T) (*tls.Config, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	now := time.Now()
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(time.Hour),
		IPAddresses:  []net.IP{net.IPv4(127, 0, 0, 1)},
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	require.NoError(t, err)
	cert, err := x509.ParseCertificate(der)
	require.NoError(t, err)
	roots := x509.NewCertPool()
	roots.AddCert(cert)
	return &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}, roots
}
