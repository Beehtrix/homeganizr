package service

import (
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/net/idna"
	"golang.org/x/text/unicode/norm"
	"golang.org/x/text/width"

	"github.com/homeganizr/homeganizr/backend/internal/mail"
)

// maxFoldRounds bounds the fold of the local part. Two rounds reach the
// fixed point for every code point (the exhaustive test checks it); the bound
// only keeps a text that would never settle from looping.
const maxFoldRounds = 8

// StoredEmail is the one form an email is stored, compared, looked up and
// counted in, from whatever spelling a request sends: it returns that form,
// or ErrInvalidEmail. Mail goes to the mailbox it went to before this form
// existed, except where two texts differ only by their width (full-width and
// half-width forms), by Unicode canonical composition (NFC), or are one
// domain by the IDNA rules:
//
//   - The whole text is trimmed, then cut at its last @ (a full-width "＠"
//     counts, as the width mapping makes it "@").
//   - The local part gets the width mapping of PRECIS (RFC 8264, width.Fold:
//     "ｋｉｍ" is "kim", a half-width katakana its full form), then lower
//     case (strings.ToLower, the rule before the stored form), then NFC (a
//     composed "é" and an "e" with a combining accent are one), until it no
//     longer changes.
//   - The domain gets no case rule of its own. One that is ASCII once width
//     mapped, with no label that starts with "xn--", is lower-cased, as
//     before; it is left to the address's own rules (a@my_host.lan and
//     a@[127.0.0.1] are addresses). Any other domain gets the IDNA lookup
//     rules, as typed and with nothing after them, and is kept in its
//     Unicode spelling: "xn--bcher-kva.de" and "BÜCHER.de" are both
//     "bücher.de". A domain those rules refuse, such as a label that starts
//     with "xn--" and does not decode, is refused.
//   - Invisible characters are refused, before and after, never removed
//     (refusedInEmail).
//
// Nothing else is joined: a wider rule joins texts that a mail provider,
// which keeps NFC forms apart (RFC 6530), or a domain registry may give to
// two people, and would send the mail of one, a password reset link too, to
// the other. The other compatibility characters (the ligature "ﬁ", the long
// "ſ", a superscript, the Thai "ำ") are neither folded nor refused: they stay
// different addresses, as they were. So do "ς" and "σ", "ı" and "i", "ß" and
// "ss", dots, plus tags and letters that only look alike (a Cyrillic "а" and
// a Latin "a"). The mail counters alone join more (mailboxKey).
//
// The shape, the length and whether the address can be mailed are checked on
// the result, since the width mapping can change all three. The function is
// pure and idempotent: StoredEmail of its own result is that result.
func StoredEmail(raw string) (string, error) {
	if !utf8.ValidString(raw) {
		return "", ErrInvalidEmail
	}
	email := strings.TrimSpace(raw)
	if strings.ContainsFunc(email, refusedInEmail) {
		return "", ErrInvalidEmail
	}
	at := lastAt(email)
	if at <= 0 || at == len(email)-1 {
		return "", ErrInvalidEmail
	}
	local, ok := foldLocalPart(email[:at])
	if !ok {
		return "", ErrInvalidEmail
	}
	_, size := utf8.DecodeRuneInString(email[at:])
	domain, ok := storedDomain(email[at+size:])
	if !ok {
		return "", ErrInvalidEmail
	}
	email = local + "@" + domain
	if !validStoredEmail(email) {
		return "", ErrInvalidEmail
	}
	return email, nil
}

// foldLocalPart is the width mapping, strings.ToLower and NFC, repeated until
// the text no longer changes. ok is false for a text that does not settle.
func foldLocalPart(local string) (string, bool) {
	for range maxFoldRounds {
		next := norm.NFC.String(strings.ToLower(width.Fold.String(local)))
		if next == local {
			return local, true
		}
		local = next
	}
	return "", false
}

// lastAt is the byte index of the last character that is an @ once width
// mapped: "@" or the full-width "＠". The text is cut there, so that the
// domain reaches the IDNA rules as it was typed.
func lastAt(email string) int {
	for i := len(email); i > 0; {
		r, size := utf8.DecodeLastRuneInString(email[:i])
		i -= size
		if r == '@' || r == '\uff20' {
			return i
		}
	}
	return -1
}

// storedDomain is the stored form of a domain as typed: a domain that is
// ASCII once width mapped, with no punycode label, is lower-cased; any other
// gets its Unicode spelling by the IDNA lookup rules (mapped, validated,
// punycode labels decoded), or false when those rules refuse it or a label
// that starts with "xn--" is left. The IDNA rules get the domain as typed:
// mail goes where they say.
func storedDomain(typed string) (string, bool) {
	// A domain written in ASCII alone, with no punycode label, has one
	// spelling once lower-cased: the IDNA rules would add nothing but
	// refusals of addresses that work, such as a@my_host.lan or
	// a@[127.0.0.1].
	if domain := width.Fold.String(typed); !punycodeOrUnicode(domain) {
		return strings.ToLower(domain), true
	}
	ascii, err := idna.Lookup.ToASCII(typed)
	if err != nil {
		return "", false
	}
	uni, err := idna.Lookup.ToUnicode(ascii)
	if err != nil || uni == "" {
		return "", false
	}
	for label := range strings.SplitSeq(uni, ".") {
		if strings.HasPrefix(label, "xn--") {
			return "", false
		}
	}
	return uni, true
}

// caseFold puts each letter in the one case of its simple case folding
// (foldRune). It serves the mail counters only (mailboxKey): "ΝΙΚΟΣ@x",
// "νικος@x" and "νικοσ@x" are three stored forms, which a provider may give
// to three people, but they share the mail limits of one mailbox, so that
// the spellings do not multiply the mail one person can be sent.
func caseFold(s string) string { return strings.Map(foldRune, s) }

// foldRune is the one letter that stands for r and every letter simple case
// folding joins with r (its orbit under unicode.SimpleFold, the statuses C
// and S of CaseFolding.txt): the lower case of the orbit's upper case letter
// (the smallest, when there are several, as "K" and the Kelvin sign), so
// "Σ", "σ" and "ς" are "σ". For a letter alone in its orbit it is the lower
// case, as strings.ToLower gives it.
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

// punycodeOrUnicode tells whether domain needs the IDNA rules: it holds a
// character outside ASCII, or a label that starts with "xn--".
func punycodeOrUnicode(domain string) bool {
	if strings.ContainsFunc(domain, func(r rune) bool { return r >= utf8.RuneSelf }) {
		return true
	}
	for label := range strings.SplitSeq(domain, ".") {
		if len(label) >= 4 && strings.EqualFold(label[:4], "xn--") {
			return true
		}
	}
	return false
}

// validStoredEmail checks the stored form: no space, something on both sides
// of the last @, at most maxEmailChars characters, NFC, and a bare mailbox
// that mail can be sent to.
func validStoredEmail(email string) bool {
	if email == "" || utf8.RuneCountInString(email) > maxEmailChars || strings.ContainsFunc(email, unicode.IsSpace) ||
		strings.ContainsFunc(email, refusedInEmail) || !norm.NFC.IsNormalString(email) {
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
