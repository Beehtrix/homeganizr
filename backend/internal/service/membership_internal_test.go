package service

import (
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/store"
)

func TestFreeColourIsTheFirstUntaken(t *testing.T) {
	members := func(colours ...string) []store.Member {
		out := make([]store.Member, len(colours))
		for i, c := range colours {
			out[i] = store.Member{Colour: c}
		}
		return out
	}
	for _, c := range []struct {
		taken []string
		want  string
		ok    bool
	}{
		{nil, "magenta", true},
		{[]string{"magenta"}, "yellow", true},
		{[]string{"magenta", "lime"}, "yellow", true},
		{[]string{"yellow", "magenta", "violet"}, "lime", true},
		{[]string{"sky", "violet", "lime", "yellow", "magenta"}, "", false},
	} {
		got, ok := freeColour(members(c.taken...))
		assert.Equal(t, c.ok, ok, c.taken)
		assert.Equal(t, c.want, got, c.taken)
	}
	assert.Len(t, MemberColours, MaxHouseholdPeople, "one colour for each person a household can hold")
}

func TestInviteLifetimeInDays(t *testing.T) {
	assert.Equal(t, 7, lifetimeDays(7*24*time.Hour))
	assert.Equal(t, 1, lifetimeDays(time.Hour), "never less than a day")
	assert.Equal(t, 2, lifetimeDays(25*time.Hour), "rounded up")
	assert.Equal(t, 3, lifetimeDays(72*time.Hour))
}

// The invite email carries no text the sender chose: the inviter is named by
// their sign-in address, and the invited person by no name.
func TestTheInviteEmail(t *testing.T) {
	s := &MembershipService{mail: &Confirmations{origin: "https://web.example.test"}}
	job := inviteDelivery{email: "kim@example.com", token: "tok", inviter: "ada&co@example.com", language: "fr", days: 7}

	free := s.message(job, false)
	assert.Equal(t, "kim@example.com", free.To)
	assert.Equal(t, "https://web.example.test/join#token=tok", free.Link, "the token travels in the fragment only")
	assert.NotEmpty(t, free.LinkText)
	assert.Contains(t, free.Text, "ada&co@example.com")
	assert.Contains(t, free.Text, "7")
	assert.True(t, strings.HasPrefix(free.Text, "Bonjour,\n"), "a greeting without a name, in the inviter's language: %q", free.Text)

	assert.Contains(t, free.LinkLine, "\u00a0: ", "French puts a no-break space before the colon (#183)")
	assert.Contains(t, free.LinkLine, free.Link)

	used := s.message(job, true)
	assert.Empty(t, used.Link, "an address with an account is never sent a link")
	assert.Empty(t, used.LinkText)
	assert.Empty(t, used.LinkLine)
	assert.NotContains(t, used.Text, "tok")
	assert.Contains(t, used.Text, "ada&co@example.com")
	assert.True(t, strings.HasPrefix(used.Text, "Bonjour,\n"), used.Text)
	assert.Equal(t, free.Subject, used.Subject, "the same subject either way")

	for _, lang := range []string{"en", "fr", "es", "de"} {
		for _, used := range []bool{false, true} {
			m := s.message(inviteDelivery{email: "kim@example.com", token: "tok", inviter: "ada@example.com", language: lang, days: 3}, used)
			assert.NotContains(t, m.Text, "<no value>", lang)
			assert.NotContains(t, m.Text, "{{", lang)
			assert.NotContains(t, m.Subject, "ada@example.com", "the subject names nobody")
		}
	}

	en := s.message(inviteDelivery{email: "kim@example.com", token: "tok", inviter: "ada@example.com", language: "de", days: 1}, false)
	require.True(t, strings.HasPrefix(en.Text, "Hello,\n\nada@example.com invited you to join their household on Homeganizr."),
		"a language the app lacks falls back to English: %q", en.Text)
	assert.Contains(t, en.Text, "1 day.", "the singular")
}

func TestCleanPersonNameSaysWhyItRefuses(t *testing.T) {
	for _, c := range []struct {
		label string
		raw   string
		want  error
	}{
		{"empty", "", ErrInvalidName},
		{"only spaces", "   ", ErrInvalidName},
		{"only invisible characters", "\u200b\u2060", ErrInvalidName},
		{"a control character", "Be\na", ErrNameUnusable},
		{"81 characters", strings.Repeat("n", 81), ErrNameTooLong},
		{"81 characters once trimmed of spaces", "  " + strings.Repeat("n", 81) + "  ", ErrNameTooLong},
		{"81 characters counted as characters, not bytes", strings.Repeat("é", 81), ErrNameTooLong},
	} {
		_, err := cleanPersonName(c.raw)
		assert.ErrorIs(t, err, c.want, c.label)
	}
	for _, raw := range []string{strings.Repeat("n", 80), "  " + strings.Repeat("n", 80) + "  ", strings.Repeat("é", 80)} {
		name, err := cleanPersonName(raw)
		require.NoError(t, err)
		assert.Equal(t, strings.TrimSpace(raw), name)
	}
}
