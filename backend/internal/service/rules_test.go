package service

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
)

func TestValidTimeZone(t *testing.T) {
	for _, tz := range []string{"Europe/Paris", "America/Argentina/Buenos_Aires", "UTC", "Etc/GMT+5", "Pacific/Auckland"} {
		assert.True(t, ValidTimeZone(tz), tz)
	}
	for _, tz := range []string{"", "Local", "Mars/Olympus", "../../etc/passwd", "Europe/Paris ", "/Europe/Paris", "europe"} {
		assert.False(t, ValidTimeZone(tz), tz)
	}
}

// Names refuse control characters and the characters that reorder text,
// and keep everything a name can hold, emoji sequences included.
func TestUnusableInName(t *testing.T) {
	for _, n := range []string{"Ada", "Zoë", "李雷", "Ana-María O'Neil", "\U0001F469\u200D\U0001F467"} {
		assert.False(t, strings.ContainsFunc(n, unusableInName), "%q", n)
	}
	for _, n := range []string{"A\x00da", "Ada\x07", "Ada\nLovelace", "\u202eCarol", "Ada\u2066", "\x7f"} {
		assert.True(t, strings.ContainsFunc(n, unusableInName), "%q", n)
	}
}

// A name must show something: one made only of spaces, zero-width or other
// invisible characters is as blank as an empty one.
func TestVisibleInName(t *testing.T) {
	for _, n := range []string{"Ada", "\u200bAda", "Zoë", "李雷", "\U0001F469\u200D\U0001F467", "\u0301"} {
		assert.True(t, strings.ContainsFunc(n, visibleInName), "%q", n)
	}
	for _, n := range []string{"", " ", "\u200b", "\u200b\u200c\u200d\u2060", "\ufeff", "\u00ad", "\u3164", "\uffa0",
		"\u115f\u1160", "\ufe0f", "\u2800", "\u3000\u200b", "\U000E0041"} {
		assert.False(t, strings.ContainsFunc(n, visibleInName), "%q", n)
	}
}

func TestSupportedLanguage(t *testing.T) {
	assert.Equal(t, "fr", supportedLanguage("fr"))
	assert.Equal(t, "en", supportedLanguage("de"))
	assert.Equal(t, "en", supportedLanguage(""))
}

func TestSessionTokens(t *testing.T) {
	token, hash, err := newSessionToken()
	assert.NoError(t, err)
	assert.Len(t, token, 43, "32 bytes, URL-safe base64 without padding")
	assert.Len(t, hash, 32)
	got, ok := sessionTokenHash(token)
	assert.True(t, ok)
	assert.Equal(t, hash, got, "only the hash is stored, and the value finds it")

	other, _, err := newSessionToken()
	assert.NoError(t, err)
	assert.NotEqual(t, token, other)

	for _, bad := range []string{"", "short", token + "x", "!" + token[1:]} {
		_, ok := sessionTokenHash(bad)
		assert.False(t, ok, bad)
	}
}

func TestMemberLimiter(t *testing.T) {
	now := t0
	l := NewMemberLimiter(60, 3, func() time.Time { return now })
	a, b := uuid.New(), uuid.New()
	for range 3 {
		ok, _ := l.Allow(a)
		assert.True(t, ok)
	}
	ok, wait := l.Allow(a)
	assert.False(t, ok)
	assert.Equal(t, time.Second, wait)
	ok, _ = l.Allow(b)
	assert.True(t, ok, "members do not share a bucket")

	now = now.Add(time.Second)
	ok, _ = l.Allow(a)
	assert.True(t, ok, "one a second refills")
	ok, _ = l.Allow(a)
	assert.False(t, ok)

	// Idle buckets are dropped.
	now = now.Add(time.Hour)
	l.Allow(b)
	assert.Len(t, l.buckets, 1)
}
