package service

import (
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/net/idna"
	"golang.org/x/text/unicode/norm"

	"github.com/homeganizr/homeganizr/backend/internal/mail"
)

// maxFoldRounds bounds the fold of StoredEmail. Two rounds reach the fixed
// point for every code point (the exhaustive test checks it); the bound only
// keeps a text that would never settle from looping.
const maxFoldRounds = 8

// StoredEmail is the one form an email is stored, compared, looked up and
// counted in, from whatever spelling a request sends: it returns that form,
// or ErrInvalidEmail. Two spellings of one mailbox give one form, and so do
// the letters that simple case folding joins (caseFold):
//
//   - The whole text is trimmed, then folded until it no longer changes:
//     Unicode compatibility normalisation (NFKC, which turns full-width
//     letters, "＠", "．" and wide spaces into their ASCII forms), simple
//     case folding (caseFold), NFKC again, trimmed again.
//   - The domain, after the last @, when it holds a character outside ASCII
//     or a label that starts with "xn--", is then put through the IDNA
//     lookup rules and kept in its Unicode spelling: "xn--bcher-kva.de" and
//     "BÜCHER.de" are both "bücher.de". The fold above runs first, so the
//     IDNA rules see its output: for a few characters, such as "İ", the
//     domain is then not the one the IDNA rules alone would give. The mail
//     goes to the domain stored. A domain those rules refuse, such as a label that starts with
//     "xn--" and does not decode, is refused. Any other domain is
//     plain ASCII, has one spelling already, and is left to the address's
//     own rules (a@my_host.lan and a@[127.0.0.1] are addresses).
//   - Invisible characters are refused, before and after the fold, never
//     removed (refusedInEmail).
//
// Dots, plus tags and letters that only look alike (a Cyrillic "а" and a
// Latin "a") are not folded: they stay different addresses.
//
// The shape, the length and whether the address can be mailed are checked on
// the result, since the fold can change all three. The function is pure and
// idempotent: StoredEmail of its own result is that result.
func StoredEmail(raw string) (string, error) {
	if !utf8.ValidString(raw) {
		return "", ErrInvalidEmail
	}
	email := strings.TrimSpace(raw)
	if strings.ContainsFunc(email, refusedInEmail) {
		return "", ErrInvalidEmail
	}
	email, ok := foldEmail(email)
	if !ok || strings.ContainsFunc(email, refusedInEmail) {
		return "", ErrInvalidEmail
	}
	at := strings.LastIndexByte(email, '@')
	if at <= 0 || at == len(email)-1 {
		return "", ErrInvalidEmail
	}
	domain, ok := unicodeDomain(email[at+1:])
	if !ok {
		return "", ErrInvalidEmail
	}
	email = email[:at+1] + domain
	if !validStoredEmail(email) {
		return "", ErrInvalidEmail
	}
	return email, nil
}

// foldEmail is NFKC, the case fold (caseFold), NFKC and a trim, repeated
// until the text no longer changes. ok is false for a text that does not
// settle.
func foldEmail(email string) (string, bool) {
	for range maxFoldRounds {
		next := strings.TrimSpace(norm.NFKC.String(caseFold(norm.NFKC.String(email))))
		if next == email {
			return email, true
		}
		email = next
	}
	return "", false
}

// caseFold puts each letter in the one case of its simple case folding
// (foldRune). Lower case alone keeps apart letters that simple case folding
// joins: the final and the other sigma ("ς" and "σ", both
// "Σ"), and so the lunate sigmas once NFKC. A person who types the upper
// case of their address, or a keyboard that does, would then reach another
// address, or none.
func caseFold(s string) string { return strings.Map(foldRune, s) }

// foldRune is the one letter that stands for r and every letter simple case
// folding joins with r (its orbit under unicode.SimpleFold, the statuses C
// and S of CaseFolding.txt): the lower case of the orbit's upper case letter
// (the smallest, when there are several, as "K" and the Kelvin sign), so
// "Σ", "σ" and "ς" are "σ", and "Ι", "ι" and the combining "ͅ" are "ι". For a
// letter alone in its orbit it is the lower case, as strings.ToLower gives it.
//
// Full case folding (status F) and the Turkic one (status T) are left out on
// purpose: they join different mailboxes. "ß" and "ss" stay two addresses,
// and so do the dotless "ı" and "i": joining them would send the mail of
// one, a password reset link too, to the other. "İ" keeps the lower case
// strings.ToLower gives it, "i".
func foldRune(r rune) rune {
	if unicode.SimpleFold(r) == r {
		return unicode.ToLower(r)
	}
	least, upper := r, rune(-1)
	if unicode.IsUpper(r) {
		upper = r
	}
	for f := unicode.SimpleFold(r); f != r; f = unicode.SimpleFold(f) {
		least = min(least, f)
		if unicode.IsUpper(f) && (upper < 0 || f < upper) {
			upper = f
		}
	}
	pick := least
	if upper >= 0 {
		pick = upper
	}
	lower := unicode.ToLower(pick)
	for f := unicode.SimpleFold(pick); f != pick; f = unicode.SimpleFold(f) {
		if f == lower {
			return lower
		}
	}
	return pick
}

// unicodeDomain is the Unicode spelling of domain by the IDNA lookup rules
// (mapped, validated, punycode labels decoded), or false when those rules
// refuse it or a label that starts with "xn--" is left.
func unicodeDomain(domain string) (string, bool) {
	// A domain written in ASCII alone, with no punycode label, has one
	// spelling already (the fold lower-cased it): the IDNA rules would add
	// nothing but refusals of addresses that work, such as a@my_host.lan or
	// a@[127.0.0.1]. It is checked by the rest of the address's rules alone.
	if !punycodeOrUnicode(domain) {
		return domain, true
	}
	ascii, err := idna.Lookup.ToASCII(domain)
	if err != nil {
		return "", false
	}
	uni, err := idna.Lookup.ToUnicode(ascii)
	if err != nil {
		return "", false
	}
	// The DNS's case rule and the fold agree on the Unicode form only once
	// it is folded like the local part.
	uni, ok := foldEmail(uni)
	if !ok || uni == "" {
		return "", false
	}
	for label := range strings.SplitSeq(uni, ".") {
		if strings.HasPrefix(label, "xn--") {
			return "", false
		}
	}
	return uni, true
}

// punycodeOrUnicode tells whether domain needs the IDNA rules: it holds a
// character outside ASCII, or a label that starts with "xn--".
func punycodeOrUnicode(domain string) bool {
	if strings.ContainsFunc(domain, func(r rune) bool { return r >= utf8.RuneSelf }) {
		return true
	}
	for label := range strings.SplitSeq(domain, ".") {
		if strings.HasPrefix(label, "xn--") {
			return true
		}
	}
	return false
}

// validStoredEmail checks the stored form: no space, something on both sides
// of the last @, at most maxEmailChars characters, NFKC, and a bare mailbox
// that mail can be sent to.
func validStoredEmail(email string) bool {
	if email == "" || utf8.RuneCountInString(email) > maxEmailChars || strings.ContainsFunc(email, unicode.IsSpace) ||
		strings.ContainsFunc(email, refusedInEmail) || !norm.NFKC.IsNormalString(email) {
		return false
	}
	at := strings.LastIndexByte(email, '@')
	return at > 0 && at < len(email)-1 && mail.ValidAddress(email)
}

// refusedInEmail is a character no email may hold, because it shows nothing
// or nothing certain: a control character (NUL included, which the database
// cannot even store), a format character, a default-ignorable code point
// (such as U+034F and the variation selectors), a Hangul filler, the blank
// Braille pattern (U+2800), or a code point the Unicode tables of Go do not
// assign. The email is refused, not
// cleaned: two addresses that differ only by such a character would
// otherwise look the same to the people who read them.
func refusedInEmail(r rune) bool {
	switch r {
	case '\u3164', '\u115f', '\u1160', '\uffa0', '\u2800':
		return true
	}
	return unicode.In(r, unicode.Cc, unicode.Cf, unicode.Cs, unicode.Other_Default_Ignorable_Code_Point, unicode.Variation_Selector) ||
		!unicode.In(r, unicode.L, unicode.M, unicode.N, unicode.P, unicode.S, unicode.Z, unicode.Co)
}
