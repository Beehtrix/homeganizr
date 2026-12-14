package service

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

// The counter value of an address: the tag after the first plus of the local
// part is cut; an address with nothing left of it, or without an at sign, is
// left as it is.
func TestMailboxKeyCutsThePlusTag(t *testing.T) {
	for in, want := range map[string]string{
		"kim@example.com":       "kim@example.com",
		"kim+1@example.com":     "kim@example.com",
		"kim+home@example.com":  "kim@example.com",
		"kim+a+b@example.com":   "kim@example.com",
		"kim+@example.com":      "kim@example.com",
		"+tag@example.com":      "+tag@example.com",
		"+@example.com":         "+@example.com",
		"kim@sub+x.example.com": "kim@sub+x.example.com",
		"kim+1":                 "kim+1",
	} {
		assert.Equal(t, want, mailboxKey(in), in)
	}
	assert.Equal(t, mailboxKey("kim+1@example.com"), mailboxKey("kim+2@example.com"))
	assert.NotEqual(t, mailboxKey("kim+1@example.com"), mailboxKey("kim+1@example.org"))
}
