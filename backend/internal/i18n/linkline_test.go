package i18n

import (
	"testing"

	"golang.org/x/text/language"
)

// French typography wants a no-break space before the colon of the link line,
// so the line is a catalogue message each language can arrange.
func TestMailLinkLineFollowsTheLanguage(t *testing.T) {
	data := Data{"Text": "Confirme ton adresse e-mail", "Link": "https://example.org/confirm"}
	cases := []struct {
		tag  language.Tag
		want string
	}{
		{language.French, "Confirme ton adresse e-mail\u00a0: https://example.org/confirm"},
		{language.English, "Confirme ton adresse e-mail: https://example.org/confirm"},
		{language.Spanish, "Confirme ton adresse e-mail: https://example.org/confirm"},
	}
	for _, c := range cases {
		if got := Render(c.tag, "mail.link_line", data); got != c.want {
			t.Errorf("%s: got %q, want %q", c.tag, got, c.want)
		}
	}
}
