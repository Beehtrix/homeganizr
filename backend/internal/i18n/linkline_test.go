package i18n

import (
	"strings"
	"testing"

	"golang.org/x/text/language"
)

// Issue #183: French typography wants a no-break space before the colon of the
// link line, so the line is a catalogue message each language can arrange.
func TestMailLinkLineFollowsTheLanguage(t *testing.T) {
	data := Data{"Text": "Confirme ton adresse e-mail", "Link": "https://example.org/confirm"}
	cases := []struct {
		tag       language.Tag
		wantBreak bool
	}{
		{language.French, true},
		{language.English, false},
		{language.Spanish, false},
	}
	for _, c := range cases {
		got := Render(c.tag, "mail.link_line", data)
		if !strings.Contains(got, "https://example.org/confirm") {
			t.Fatalf("%s: link missing from %q", c.tag, got)
		}
		if hasBreak := strings.Contains(got, "\u00a0:"); hasBreak != c.wantBreak {
			t.Fatalf("%s: no-break space before the colon = %v, want %v (%q)", c.tag, hasBreak, c.wantBreak, got)
		}
	}
}
