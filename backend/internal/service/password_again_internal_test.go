package service

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
)

// A service built without the devices repository has nowhere to count wrong
// tries, so it never checks a password: it refuses, whatever the password.
func TestConfirmPasswordRefusesWhenThereIsNowhereToCountTries(t *testing.T) {
	s := NewAccountService(AccountDeps{HouseholdTx: direct{}}, AccountConfig{})
	ctx := auth.With(context.Background(), auth.Identity{MemberID: uuid.New(), HouseholdID: uuid.New(), SessionKey: []byte("session")})
	err := s.ConfirmPassword(ctx, "any password")
	require.ErrorIs(t, err, errNoDevices)
	assert.NotErrorIs(t, err, ErrWrongPassword)
}
