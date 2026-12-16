package service

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestConfirmationEmailLinkLine(t *testing.T) {
	s := &Confirmations{origin: "https://example.test"}
	free := s.message(confirmationDelivery{email: "ada@example.com", token: "tok", language: "fr"}, false)
	assert.Equal(t,
		"Confirme ton adresse e-mail\u00a0: https://example.test/confirm#token=tok",
		free.LinkLine)
	used := s.message(confirmationDelivery{email: "ada@example.com", token: "tok", language: "fr"}, true)
	assert.Contains(t, used.LinkLine, "\u00a0: https://example.test/signin")
	assert.NotContains(t, used.LinkLine, "tok")
}
