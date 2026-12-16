package service

import (
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"golang.org/x/text/language"
)

// linkLine renders the plain-text line that carries a link in the member's
// language, so each catalogue can place punctuation before the colon itself.
func linkLine(lang language.Tag, linkText i18n.MessageID, link string) string {
	label := i18n.Render(lang, linkText, nil)
	return i18n.Render(lang, i18n.MailLinkLine, i18n.Data{"Text": label, "Link": link})
}
