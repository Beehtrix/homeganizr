package mail

import (
	"bytes"
	"errors"
	"fmt"
	"html/template"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	stdmail "net/mail"
	"net/textproto"
	"net/url"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// Message contains already localized plain text and, optionally, a link and its
// label. Text may contain newlines. To is a bare mailbox address.
type Message struct {
	To       string
	Subject  string
	Text     string
	Link     string
	LinkText string
	// LinkLine is the whole plain-text link line, already localized. When Link
	// is set, LinkLine must be set and contain Link exactly once.
	LinkLine string
}

var bodyTemplate = template.Must(template.New("email").Parse(
	`<!doctype html><html><body>{{range .Lines}}{{if .}}<p>{{.}}</p>{{end}}{{end}}{{if .Link}}<p><a href="{{.Link}}">{{.LinkText}}</a></p>{{end}}</body></html>`,
))

func render(from string, message Message, date time.Time) ([]byte, error) {
	if !ValidAddress(message.To) {
		return nil, errors.New("invalid SMTP recipient address")
	}
	if message.Subject == "" || len(message.Subject) > 989 || !utf8.ValidString(message.Subject) || hasControl(message.Subject) {
		return nil, errors.New("invalid email subject")
	}
	if (message.Link == "") != (message.LinkText == "") ||
		(message.Link == "") != (message.LinkLine == "") ||
		(message.Link != "" && (!validLink(message.Link) || hasControl(message.LinkText) ||
			hasControl(message.LinkLine) || !utf8.ValidString(message.LinkLine) ||
			strings.Count(message.LinkLine, message.Link) != 1)) {
		return nil, errors.New("invalid email link")
	}

	body := strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(message.Text)
	var html bytes.Buffer
	if err := bodyTemplate.Execute(&html, struct {
		Lines    []string
		Link     string
		LinkText string
	}{strings.Split(body, "\n"), message.Link, message.LinkText}); err != nil {
		return nil, errors.New("email HTML rendering failed")
	}
	if message.Link != "" {
		body += "\n\n" + message.LinkLine
	}

	var payload bytes.Buffer
	parts := multipart.NewWriter(&payload)
	subject := mime.BEncoding.Encode("UTF-8", message.Subject)
	if subject != message.Subject {
		// Fold between encoded words, where whitespace is ignored by the decoder.
		subject = strings.ReplaceAll(subject, "?= =?", "?=\r\n =?")
	}
	fmt.Fprintf(&payload, "From: <%s>\r\nTo: <%s>\r\nSubject: %s\r\nDate: %s\r\nMIME-Version: 1.0\r\nContent-Type: %s\r\n\r\n",
		from, message.To, subject, date.Format(time.RFC1123Z),
		mime.FormatMediaType("multipart/alternative", map[string]string{"boundary": parts.Boundary()}))

	if err := writePart(parts, "text/plain", body); err != nil {
		return nil, err
	}
	if err := writePart(parts, "text/html", html.String()); err != nil {
		return nil, err
	}
	if err := parts.Close(); err != nil {
		return nil, errors.New("email MIME rendering failed")
	}
	return payload.Bytes(), nil
}

func writePart(parts *multipart.Writer, contentType, content string) error {
	header := textproto.MIMEHeader{
		"Content-Type":              {contentType + "; charset=UTF-8"},
		"Content-Transfer-Encoding": {"quoted-printable"},
	}
	part, err := parts.CreatePart(header)
	if err != nil {
		return errors.New("email MIME part creation failed")
	}
	encoded := quotedprintable.NewWriter(part)
	if _, err := encoded.Write([]byte(content)); err != nil {
		return errors.New("email MIME part write failed")
	}
	if err := encoded.Close(); err != nil {
		return errors.New("email MIME part encoding failed")
	}
	return nil
}

// ValidAddress reports whether value is a bare mailbox usable in an SMTP envelope.
func ValidAddress(value string) bool {
	if len(value) > 254 || !utf8.ValidString(value) || strings.ContainsAny(value, "<>") ||
		strings.ContainsFunc(value, unicode.IsSpace) || hasControl(value) ||
		strings.ContainsFunc(value, func(r rune) bool { return unicode.Is(unicode.Cf, r) }) {
		return false
	}
	address, err := stdmail.ParseAddress(value)
	return err == nil && address.Address == value
}

func validLink(value string) bool {
	link, err := url.Parse(value)
	return err == nil && (link.Scheme == "https" || link.Scheme == "http") &&
		link.Hostname() != "" && link.User == nil && !hasControl(value) &&
		!strings.ContainsFunc(value, unicode.IsSpace)
}

func hasControl(value string) bool {
	return strings.ContainsFunc(value, unicode.IsControl)
}

func isASCII(value string) bool {
	return !strings.ContainsFunc(value, func(r rune) bool { return r >= utf8.RuneSelf })
}
