package service

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"

	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/mail"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/store"
)

// The reset email is in the member's language, states how long the link
// lasts, in hours when the lifetime is whole hours and otherwise in minutes,
// says that doing nothing leaves the password as it is, and carries the
// token in the fragment of the public origin's reset screen.
func TestThePasswordResetEmail(t *testing.T) {
	for name, c := range map[string]struct {
		language string
		lifetime time.Duration
		subject  string
		lasts    string
		nothing  string
		linkText string
		linkLine string
	}{
		"english, an hour":    {"en", time.Hour, "Choose a new password for Homeganizr", "expires in 1 hour.", "your password stays as it is.", "Choose a new password", "Choose a new password: https://home.example/reset-password#token=the-token"},
		"french, two hours":   {"fr", 2 * time.Hour, "Choisis un nouveau mot de passe pour Homeganizr", "expire dans 2 heures.", "ton mot de passe reste le même.", "Choisis un nouveau mot de passe", "Choisis un nouveau mot de passe\u00a0: https://home.example/reset-password#token=the-token"},
		"spanish, 90 minutes": {"es", 90 * time.Minute, "Elige una contraseña nueva para Homeganizr", "caduca en 90 minutos.", "tu contraseña sigue siendo la misma.", "Elige una contraseña nueva", "Elige una contraseña nueva: https://home.example/reset-password#token=the-token"},
		"unknown language":    {"de", time.Hour, "Choose a new password for Homeganizr", "expires in 1 hour.", "your password stays as it is.", "Choose a new password", "Choose a new password: https://home.example/reset-password#token=the-token"},
	} {
		t.Run(name, func(t *testing.T) {
			s := &PasswordResetService{mail: &Confirmations{origin: "https://home.example"}, cfg: PasswordResetConfig{Lifetime: c.lifetime}}
			m := s.message(passwordResetDelivery{email: "ada@example.com", token: "the-token"}, c.language)
			assert.Equal(t, "ada@example.com", m.To)
			assert.Equal(t, c.subject, m.Subject)
			assert.Contains(t, m.Text, c.lasts)
			assert.Contains(t, m.Text, c.nothing)
			assert.NotContains(t, m.Text, "ada@example.com", "no typed text in the email")
			assert.Equal(t, "https://home.example/reset-password#token=the-token", m.Link)
			assert.Equal(t, c.linkText, m.LinkText)
			assert.Equal(t, c.linkLine, m.LinkLine)
		})
	}
}

// fakeResets keeps a member's links in memory, as the worker sees them.
type fakeResets struct {
	store.PasswordResetRepository
	mu           sync.Mutex
	links        map[string]bool
	discardErr   error
	supersedeErr error
	superseded   int
	discardLive  bool // whether the context Discard ran in was still live
}

func (f *fakeResets) Issue(_ context.Context, member uuid.UUID, hash []byte, _ time.Duration) (store.PasswordReset, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.links[string(hash)] = true
	return store.PasswordReset{MemberID: member, HouseholdID: resetHousehold}, nil
}

func (f *fakeResets) Discard(ctx context.Context, hash []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.discardLive = ctx.Err() == nil
	if f.discardErr != nil {
		return f.discardErr
	}
	delete(f.links, string(hash))
	return nil
}

func (f *fakeResets) Supersede(context.Context, []byte) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.superseded++
	return 0, f.supersedeErr
}

type resetRecipient struct{ store.CredentialRepository }

func (resetRecipient) FindByEmail(context.Context, string) (store.Credential, error) {
	return store.Credential{MemberID: resetMember, HouseholdID: resetHousehold, Email: "ada@example.com", PasswordHash: "$argon2id$x"}, nil
}

type resetMembers struct{ store.MemberRepository }

func (resetMembers) Get(context.Context, uuid.UUID) (store.Member, error) {
	return store.Member{ID: resetMember, Language: "en"}, nil
}

var (
	resetHousehold = uuid.MustParse("01930000-0000-7000-8000-000000000001")
	resetMember    = uuid.MustParse("01930000-0000-7000-8000-000000000002")
)

// A send cut short by the worker stopping (its context cancelled) deletes
// the new link, in a context of its own, and leaves the earlier link
// working; nothing is logged as a failure. When the link cannot be deleted,
// one Warn says so, with the ids.
func TestAResetEmailCutShortByShutdown(t *testing.T) {
	for name, c := range map[string]struct {
		discardErr error
		kept       []string
		warn       bool
	}{
		"the new link is deleted":        {nil, []string{"earlier"}, false},
		"the new link cannot be deleted": {errors.New("database gone"), []string{"earlier", "new"}, true},
	} {
		t.Run(name, func(t *testing.T) {
			logger, logs := logtest.New(t)
			root, stop := context.WithCancel(observability.WithLogger(t.Context(), logger))
			defer stop()
			pass := confirmationLookupFunc(func(ctx context.Context, fn func(context.Context) error) error { return fn(ctx) })
			accounts := NewAccountService(AccountDeps{
				Credentials: resetRecipient{}, Members: resetMembers{}, IdentityTx: pass, HouseholdTx: pass,
			}, AccountConfig{})
			sending := make(chan struct{})
			sender := confirmationSendFunc(func(ctx context.Context, _ mail.Message) error {
				close(sending)
				<-ctx.Done() // a mail server that never answers
				return ctx.Err()
			})
			resets := &fakeResets{links: map[string]bool{"earlier": true}, discardErr: c.discardErr}
			s := NewPasswordResetService(accounts, NewConfirmations(root, accounts, sender, "https://home.example"), resets, nil,
				PasswordResetConfig{Lifetime: time.Hour})

			done := make(chan struct{})
			go func() {
				defer close(done)
				s.deliver(root, passwordResetDelivery{email: "ada@example.com", token: "t", hash: []byte("new")})
			}()
			<-sending
			stop()
			<-done

			var kept []string
			for l := range resets.links {
				kept = append(kept, l)
			}
			assert.ElementsMatch(t, c.kept, kept)
			assert.True(t, resets.discardLive, "the clean-up does not inherit the cancellation")
			assert.Zero(t, resets.superseded, "the earlier link is not retired")
			assert.Empty(t, logs.AtLevel("ERROR"))
			assert.Empty(t, logs.Find("password reset email sent"))
			if !c.warn {
				assert.Empty(t, logs.AtLevel("WARN"))
				return
			}
			warn := logs.One("unsent password reset link not deleted")
			assert.Equal(t, "WARN", warn.Level)
			assert.Equal(t, resetHousehold.String(), warn.Str(observability.KeyHouseholdID))
			assert.Equal(t, resetMember.String(), warn.Str(observability.KeyMemberID))
		})
	}
}

// When the earlier links cannot be retired after a send, one Warn says so,
// with the same ids as the line that says the email was sent.
func TestEarlierResetLinksNotRetiredAreLogged(t *testing.T) {
	logger, logs := logtest.New(t)
	ctx := observability.WithLogger(t.Context(), logger)
	pass := confirmationLookupFunc(func(ctx context.Context, fn func(context.Context) error) error { return fn(ctx) })
	accounts := NewAccountService(AccountDeps{
		Credentials: resetRecipient{}, Members: resetMembers{}, IdentityTx: pass, HouseholdTx: pass,
	}, AccountConfig{})
	sender := confirmationSendFunc(func(context.Context, mail.Message) error { return nil })
	resets := &fakeResets{links: map[string]bool{"earlier": true}, supersedeErr: errors.New("database gone")}
	s := NewPasswordResetService(accounts, NewConfirmations(ctx, accounts, sender, "https://home.example"), resets, nil,
		PasswordResetConfig{Lifetime: time.Hour})
	s.deliver(ctx, passwordResetDelivery{email: "ada@example.com", token: "t", hash: []byte("new")})

	warn := logs.One("earlier password reset links not retired")
	sent := logs.One("password reset email sent")
	for _, key := range []string{observability.KeyHouseholdID, observability.KeyMemberID} {
		assert.NotEmpty(t, warn.Str(key), key)
		assert.Equal(t, sent.Str(key), warn.Str(key), key)
	}
}
