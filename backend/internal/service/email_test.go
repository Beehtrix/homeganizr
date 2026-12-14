package service

import (
	"strings"
	"testing"
	"unicode"
	"unicode/utf8"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/text/unicode/norm"

	"github.com/homeganizr/homeganizr/backend/internal/mail"
)

func stored(t *testing.T, raw string) string {
	t.Helper()
	email, err := StoredEmail(raw)
	require.NoError(t, err, "%q", raw)
	return email
}

// Spellings of one mailbox give one stored form.
func TestStoredEmailGivesOneFormForEverySpelling(t *testing.T) {
	for want, spellings := range map[string][]string{
		"ada@example.com": {"ada@example.com", "  Ada@Example.COM\t", "ＡＤＡ@ＥＸＡＭＰＬＥ．ＣＯＭ", "ada＠example.com", "\u3000ada@example.com\u00a0"},
		"kim@example.com": {"ｋｉｍ@ｅｘａｍｐｌｅ．ｃｏｍ", "ｋim@example.com"},
		// A composed é and an e followed by a combining acute.
		"zoé@example.com": {"zoé@example.com", "zoe\u0301@example.com", "ZOE\u0301@EXAMPLE.COM"},
		// The Unicode and punycode spellings of a domain.
		"kim@bücher.de":                  {"kim@bücher.de", "kim@xn--bcher-kva.de", "kim@XN--BCHER-KVA.DE", "kim@BÜCHER.de", "kim@bu\u0308cher.de"},
		"kim@sub.bücher.de":              {"kim@sub.xn--bcher-kva.de", "kim@ｓｕｂ。bücher.de"},
		"a@b":                            {"a@b"},
		"first.last+tag@sub.example.org": {"First.Last+Tag@Sub.Example.org"},
	} {
		for _, raw := range spellings {
			assert.Equal(t, want, stored(t, raw), "%q", raw)
		}
	}
}

// Invisible characters are refused, before and after the fold, and so is
// anything that is not an address once folded.
func TestStoredEmailRefuses(t *testing.T) {
	for _, raw := range []string{
		"", " ", "ada", "@example.com", "ada@", "ada lovelace@example.com", "ada@exa\tmple.com",
		"a\x00@example.com", "ada@exam\x07ple.com", "ada@example.com\u202e",
		"ad\u00ada@example.com", // soft hyphen (format)
		"ada\u200b@example.com", // zero-width space (format)
		"ad\u034fa@example.com", // combining grapheme joiner (default-ignorable)
		"ada\u3164@example.com", // Hangul filler
		"ada@exa\u3164mple.com", // in the domain too
		"ada\u115f@example.com", // Hangul choseong filler
		"ada\u1160@example.com", // Hangul jungseong filler
		"ada\uffa0@example.com",
		"ada\u2800@example.com",         // blank Braille pattern
		"\u2800@example.com",            // halfwidth Hangul filler
		"ada\ufe0f@example.com",         // variation selector
		"ada\U000E0100@example.com",     // variation selector supplement
		"ada\U000E0041@example.com",     // tag character
		"ada\u0378@example.com",         // unassigned
		"ada\U000EFFFF@example.com",     // unassigned
		"ada\u2028@example.com",         // line separator
		"ada\u3000lovelace@example.com", // a wide space becomes a space
		"ada@xn--zz.com",                // punycode that does not decode
		"ada@xn--ada.com",               // decodes to something the rules refuse
		"ada@example..com",              // empty label
		"ada@ex ample.com",              // space
		"<ada@example.com>",             // not a bare mailbox
		strings.Repeat("a", 243) + "@example.com",
		strings.Repeat("ａ", 243) + "@example.com", // longer than 254 once folded
		string([]byte{'a', 0xff, '@', 'b'}),       // not UTF-8
	} {
		_, err := StoredEmail(raw)
		assert.ErrorIs(t, err, ErrInvalidEmail, "%q", raw)
	}
	assert.Equal(t, strings.Repeat("a", 242)+"@example.com", stored(t, strings.Repeat("ａ", 242)+"@example.com"))
}

// mainAccepts is the rule the household, invite and reset flows applied
// before the stored form: trimmed and lower-cased, something on both sides
// of the last @, no space, control or format character, at most 254
// characters, and a bare mailbox mail can be sent to.
func mainAccepts(raw string) (string, bool) {
	email := strings.ToLower(strings.TrimSpace(raw))
	if email == "" || utf8.RuneCountInString(email) > maxEmailChars ||
		strings.ContainsAny(email, " \t\n\r\v\f") ||
		strings.ContainsFunc(email, func(r rune) bool { return unicode.Is(unicode.Cc, r) || unicode.Is(unicode.Cf, r) }) {
		return "", false
	}
	at := strings.LastIndexByte(email, '@')
	return email, at > 0 && at < len(email)-1 && mail.ValidAddress(email)
}

// An address written in ASCII alone, with no punycode label, gets what it
// got before the stored form: the same answer and the same form. The IDNA
// rules never see such a domain, so a host name with an underscore or an
// address literal still works.
func TestStoredEmailKeepsTheRuleOfAnASCIIAddress(t *testing.T) {
	for _, raw := range []string{"a@my_host.lan", "A@[127.0.0.1]", "kim@[IPv6:2001:db8::1]", "ada@-example.com", "ada@example-.com",
		"ab--c@ab--c.example", "ada@example..com", "ada@.example.com", "ada@example.com.", "a@b", "a@localhost"} {
		want, ok := mainAccepts(raw)
		got, err := StoredEmail(raw)
		if assert.Equal(t, ok, err == nil, "%q", raw) && ok {
			assert.Equal(t, want, got, "%q", raw)
		}
	}
	assert.Equal(t, "a@my_host.lan", stored(t, "A@My_Host.LAN"))
	assert.Equal(t, "a@[127.0.0.1]", stored(t, "a@[127.0.0.1]"))
	// Every printable ASCII character, in the local part and in the domain.
	for c := rune(0x21); c < 0x7f; c++ {
		for _, raw := range []string{"a" + string(c) + "b@example.com", "ab@ex" + string(c) + "ample.com", "ab@" + string(c) + "x.example.com"} {
			want, ok := mainAccepts(raw)
			got, err := StoredEmail(raw)
			if assert.Equal(t, ok, err == nil, "%q", raw) && ok {
				assert.Equal(t, want, got, "%q", raw)
			}
		}
	}
}

// Dots, plus tags and letters that only look alike are not folded, and
// neither are the letters only full or Turkic case folding joins: those are
// different mailboxes.
func TestStoredEmailKeepsDifferentAddressesApart(t *testing.T) {
	for _, pair := range [][2]string{
		{"ada@example.com", "аda@example.com"}, // Cyrillic а
		{"ada@example.com", "ada@exаmple.com"}, // Cyrillic а in the domain
		{"ada.lovelace@example.com", "adalovelace@example.com"},
		{"ada+home@example.com", "ada@example.com"},
		{"ada@example.com", "ada@example.org"},
		{"k\u0131m@example.com", "kim@example.com"}, // dotless i
		{"K\u0131M@example.com", "KIM@example.com"},
		{"stra\u00dfe@example.com", "strasse@example.com"}, // sharp s
		{"STRA\u1e9eE@example.com", "STRASSE@example.com"},
		{"ada@stra\u00dfe.de", "ada@strasse.de"},
	} {
		assert.NotEqual(t, stored(t, pair[0]), stored(t, pair[1]), "%q %q", pair[0], pair[1])
	}
}

// Over every code point, in the local part and in the domain: the stored
// form is a fixed point, is NFKC, can be mailed, and holds no refused
// character and no punycode label; and every code point simple case
// folding joins with it gives the same stored form, or is refused with it.
func TestStoredEmailIsIdempotentAndNFKCForEveryCodePoint(t *testing.T) {
	check := func(raw string) {
		email, err := StoredEmail(raw)
		if err != nil {
			return
		}
		if !norm.NFKC.IsNormalString(email) {
			t.Errorf("%q: %q is not NFKC", raw, email)
		}
		if strings.ContainsFunc(email, refusedInEmail) {
			t.Errorf("%q: %q holds a refused character", raw, email)
		}
		if !mail.ValidAddress(email) {
			t.Errorf("%q: %q cannot be mailed", raw, email)
		}
		again, err := StoredEmail(email)
		if err != nil || again != email {
			t.Errorf("%q: %q is not a fixed point (%q, %v)", raw, email, again, err)
		}
		if domain := email[strings.LastIndexByte(email, '@')+1:]; strings.HasPrefix(domain, "xn--") || strings.Contains(domain, ".xn--") {
			t.Errorf("%q: %q has a punycode label", raw, email)
		}
	}
	for r := rune(0); r <= unicode.MaxRune; r++ {
		if !utf8.ValidRune(r) {
			continue
		}
		c := string(r)
		for _, at := range []func(string) string{
			func(c string) string { return "a" + c + "@example.com" },
			func(c string) string { return c + "@example.com" },
			func(c string) string { return "a@ex" + c + "ample.com" },
		} {
			check(at(c))
			// Every letter simple case folding joins with c (its orbit) is
			// the same address as c, or all are refused.
			want, wantErr := StoredEmail(at(c))
			for f := unicode.SimpleFold(r); f != r; f = unicode.SimpleFold(f) {
				got, err := StoredEmail(at(string(f)))
				if (err == nil) != (wantErr == nil) || got != want {
					t.Errorf("%U: %q gives %q (%v), %U gives %q (%v)", r, at(c), want, wantErr, f, got, err)
				}
			}
		}
		if t.Failed() {
			return
		}
	}
}

// The mail counters key a mailbox by its stored form, without its plus tag.
func TestMailboxKeyOfTheStoredForm(t *testing.T) {
	assert.Equal(t, mailboxKey(stored(t, "kim@x.com")), mailboxKey(stored(t, "ｋim+1@x.com")))
	assert.Equal(t, mailboxKey(stored(t, "kim@bücher.de")), mailboxKey(stored(t, "Kim+2@xn--bcher-kva.de")))
}

// The stored forms are pinned. The migration that rewrote the stored rows
// (migrate, 00023_email_stored_form.go) calls this function, and every row
// written since holds its output: a change to any output here leaves rows in
// a form the server no longer computes, so that their members can no longer
// sign in. Do not edit this table to make the test pass: a change needs a new
// migration that rewrites the stored rows into the new form.
func TestStoredFormsArePinned(t *testing.T) {
	const why = "the stored form changed: write a new migration that rewrites the stored rows (credentials, invites, " +
		"pending_household_confirmations) into the new form before changing this table"
	for raw, want := range map[string]string{
		"  Ada@Example.COM\t":            "ada@example.com",
		"ＫＩＭ@ＥＸＡＭＰＬＥ．ＣＯＭ":                "kim@example.com",
		"zoé@example.com":               "zoé@example.com",
		"kim@xn--bcher-kva.de":           "kim@bücher.de",
		"KIM@BÜCHER.DE":                  "kim@bücher.de",
		"kim@sub。bücher.de":              "kim@sub.bücher.de",
		"Straße@straße.de":               "straße@straße.de",
		"ﬀ@example.com":                  "ff@example.com",
		"①@example.com":                  "1@example.com",
		"First.Last+Tag@Sub.Example.org": "first.last+tag@sub.example.org",
		"аda@example.com":                "аda@example.com",
		"a@My_Host.LAN":                  "a@my_host.lan",
		"a@[127.0.0.1]":                  "a@[127.0.0.1]",
		"ada@例え.jp":                      "ada@例え.jp",
		"k\u03f2m@example.com":           "k\u03c3m@example.com",
		"K\u03f9M@example.com":           "k\u03c3m@example.com",
		"k\u03c2m@example.com":           "k\u03c3m@example.com",
		"K\u03a3M@example.com":           "k\u03c3m@example.com",
		"k\u0131m@example.com":           "k\u0131m@example.com",
		"K\u0130M@example.com":           "kim@example.com",
		"k\u0345m@example.com":           "k\u03b9m@example.com",
		"\u1c80a@example.com":            "\u0432a@example.com",
		"\u1c88a@example.com":            "\ua64ba@example.com",
		"STRASSE@example.com":            "strasse@example.com",
		"STRA\u1e9eE@example.com":        "stra\u00dfe@example.com",
		"KIM@EXAMPLE.COM":                "kim@example.com",
		"ada@xn--r8jz45g.jp":             "ada@例え.jp",
	} {
		got, err := StoredEmail(raw)
		require.NoError(t, err, "%q: %s", raw, why)
		assert.Equal(t, want, got, "%q: %s", raw, why)
	}
	for _, raw := range []string{"adaㅤ@example.com", "ada⠀@example.com", "ad͏a@example.com", "ada@xn--zz.com", "ada"} {
		_, err := StoredEmail(raw)
		assert.ErrorIs(t, err, ErrInvalidEmail, "%q: %s", raw, why)
	}
}
