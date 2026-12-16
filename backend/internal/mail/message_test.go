package mail

import (
	"bytes"
	"io"
	"mime"
	"mime/multipart"
	stdmail "net/mail"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestRenderMultipart(t *testing.T) {
	message := Message{
		To:       example.To,
		Subject:  strings.Repeat("Confirmez votre adresse électronique. ", 6),
		Text:     "<script>alert(1)</script>\r\n. Español & français",
		Link:     "https://example.test/confirm?token=a&other=b",
		LinkText: `Ouvrir le lien "<test>"`,
		LinkLine: "Ouvrir le lien \"<test>\"\u00a0: https://example.test/confirm?token=a&other=b",
	}
	date := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	payload, err := render(from, message, date)
	require.NoError(t, err)
	require.NotContains(t, strings.ReplaceAll(string(payload), "\r\n", ""), "\n")

	parsed, err := stdmail.ReadMessage(bytes.NewReader(payload))
	require.NoError(t, err)
	require.Equal(t, "<"+from+">", parsed.Header.Get("From"))
	require.Equal(t, "<"+message.To+">", parsed.Header.Get("To"))
	subject, err := new(mime.WordDecoder).DecodeHeader(parsed.Header.Get("Subject"))
	require.NoError(t, err)
	require.Equal(t, message.Subject, subject)
	sentAt, err := parsed.Header.Date()
	require.NoError(t, err)
	require.True(t, date.Equal(sentAt))
	require.Equal(t, "1.0", parsed.Header.Get("MIME-Version"))

	mediaType, params, err := mime.ParseMediaType(parsed.Header.Get("Content-Type"))
	require.NoError(t, err)
	require.Equal(t, "multipart/alternative", mediaType)
	parts := multipart.NewReader(parsed.Body, params["boundary"])

	plain := readPart(t, parts, "text/plain")
	require.Equal(t, message.Text+"\r\n\r\n"+message.LinkLine, plain)
	html := readPart(t, parts, "text/html")
	require.Contains(t, html, "&lt;script&gt;alert(1)&lt;/script&gt;")
	require.Contains(t, html, "Español &amp; français")
	require.Contains(t, html, `href="https://example.test/confirm?token=a&amp;other=b"`)
	require.Contains(t, html, "Ouvrir le lien &#34;&lt;test&gt;&#34;")
	require.NotContains(t, html, "<script>")
	_, err = parts.NextPart()
	require.ErrorIs(t, err, io.EOF)
}

func TestRenderRejectsUnsafeHeadersAndLinks(t *testing.T) {
	for _, tc := range []struct {
		name string
		edit func(*Message)
		want string
	}{
		{"recipient newline", func(m *Message) { m.To += "\r\nBcc: " + from }, "invalid SMTP recipient address"},
		{"recipient SMTP parameters", func(m *Message) { m.To += "> NOTIFY=SUCCESS" }, "invalid SMTP recipient address"},
		{"recipient list", func(m *Message) { m.To += "," + from }, "invalid SMTP recipient address"},
		{"recipient display name", func(m *Message) { m.To = "Recipient <" + m.To + ">" }, "invalid SMTP recipient address"},
		{"subject newline", func(m *Message) { m.Subject += "\nBcc:" + from }, "invalid email subject"},
		{"unsafe link", func(m *Message) { m.Link, m.LinkText = "javascript:alert(1)", "Open" }, "invalid email link"},
		{"relative link", func(m *Message) { m.Link, m.LinkText = "/confirm", "Open" }, "invalid email link"},
		{"link without label", func(m *Message) { m.Link = "https://example.test/confirm" }, "invalid email link"},
		{"link without line", func(m *Message) {
			m.Link, m.LinkText = "https://example.test/confirm", "Open"
		}, "invalid email link"},
		{"line without link", func(m *Message) {
			m.LinkLine = "Open: https://example.test/confirm"
		}, "invalid email link"},
		{"line missing link", func(m *Message) {
			m.Link, m.LinkText, m.LinkLine = "https://example.test/confirm", "Open", "Open"
		}, "invalid email link"},
		{"line repeats link", func(m *Message) {
			m.Link, m.LinkText = "https://example.test/confirm", "Open"
			m.LinkLine = "Open: https://example.test/confirm https://example.test/confirm"
		}, "invalid email link"},
		{"line newline", func(m *Message) {
			m.Link, m.LinkText = "https://example.test/confirm", "Open"
			m.LinkLine = "Open: https://example.test/confirm\nBcc: other@example.test"
		}, "invalid email link"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			message := example
			tc.edit(&message)
			_, err := render(from, message, time.Time{})
			require.EqualError(t, err, tc.want)
		})
	}
}

func readPart(t *testing.T, parts *multipart.Reader, contentType string) string {
	t.Helper()
	part, err := parts.NextPart()
	require.NoError(t, err)
	require.Equal(t, contentType+"; charset=UTF-8", part.Header.Get("Content-Type"))
	body, err := io.ReadAll(part)
	require.NoError(t, err)
	return string(body)
}
