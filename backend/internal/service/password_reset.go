package service

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/events"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/lookup"
	"github.com/homeganizr/homeganizr/backend/internal/mail"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/tenant"
)

// Why a request about a forgotten password is refused. The handler turns
// each into its answer; none of them is a failure of the server.
var (
	ErrPasswordResetUnavailable = errors.New("password reset emails cannot be accepted for delivery right now")
	ErrPasswordResetLink        = errors.New("the password reset link is unusable")
	ErrPasswordResetSignedIn    = errors.New("choosing a new password with a link requires signing out")
)

const (
	// LimitPasswordResetRequest names the limits on asking for a link
	// (TooManyError.Limit).
	LimitPasswordResetRequest = "password_reset_request"
	// LimitPasswordReset names the limits on using a link.
	LimitPasswordReset = "password_reset"

	limitPasswordResetRecipientMinute = "password_reset_recipient_minute"
	limitPasswordResetRecipient       = "password_reset_recipient"
	limitPasswordResetToken           = "password_reset_token"

	// passwordResetWindow is the window of every hourly password reset
	// limit; passwordResetRecipientCooldown the one-a-minute rule per
	// address.
	passwordResetWindow            = time.Hour
	passwordResetRecipientCooldown = time.Minute
	// passwordResetCleanupTimeout bounds the work the worker does after the
	// send (retiring the earlier links, or the new one when the send
	// failed), which runs even when the worker is stopping.
	passwordResetCleanupTimeout = 5 * time.Second
)

// Defaults of PasswordResetConfig (the configuration's defaults).
const (
	DefaultPasswordResetLifetime            = time.Hour
	DefaultPasswordResetRequestLimit        = 5
	DefaultPasswordResetRequestNetworkLimit = 50
	DefaultPasswordResetRecipientLimit      = 5
)

// PasswordResetConfig is what the operator decides about reset links.
type PasswordResetConfig struct {
	// Lifetime is how long a link works, from when it is stored.
	Lifetime time.Duration
	// RequestLimit requests from one network address (an IPv6 /64) per
	// hour, and RequestNetworkLimit from one IPv6 /48; past either, 429.
	RequestLimit        int
	RequestNetworkLimit int
	// RecipientLimit emails to one address per hour, besides one a minute;
	// past either, nothing is sent and the answer is the same.
	RecipientLimit int
}

// PasswordResetTransactor scopes a redemption, the new password and the new
// session to one household transaction.
type PasswordResetTransactor interface {
	DoPasswordReset(ctx context.Context, fn func(ctx context.Context) error) error
}

// PasswordResetService lets a member who no longer knows their password get
// back in by email (docs/product.md, "Forgotten password"). Its emails go
// through the same bounded delivery queue and worker as the household
// confirmation and invite emails.
type PasswordResetService struct {
	accounts *AccountService
	mail     *Confirmations
	resets   store.PasswordResetRepository
	resetTx  PasswordResetTransactor
	cfg      PasswordResetConfig
}

// NewPasswordResetService returns the service. mail is the delivery queue the
// confirmation emails use.
func NewPasswordResetService(accounts *AccountService, mail *Confirmations, resets store.PasswordResetRepository, resetTx PasswordResetTransactor, cfg PasswordResetConfig) *PasswordResetService {
	return &PasswordResetService{accounts: accounts, mail: mail, resets: resets, resetTx: resetTx, cfg: cfg}
}

// passwordResetDelivery is one reset email to send: the address as it was
// typed (normalised), the link's token and its hash. Nothing else: whether
// the address belongs to a member is only looked up by the worker.
type passwordResetDelivery struct {
	email, token, requestID string
	hash                    []byte
}

// Request asks for a reset link to be emailed to email. It does the same
// work, writes the same rows and gives the same answer whether or not the
// email belongs to a member: it checks the address's shape
// (ErrInvalidEmail), counts the request against the network address and its
// IPv6 /48 (*TooManyError, whatever the email), reserves a place in the
// delivery queue (ErrPasswordResetUnavailable when it is full, whatever the
// email), counts the email against its own limits (one a minute,
// RecipientLimit an hour; past either nothing is sent, silently), and hands
// the delivery to the worker. Whether the address belongs to a member is
// looked up for every address, before the email's counters are written (they
// are protected from eviction when it does), and again by the worker, after
// the answer, which sends nothing to an address without a member.
func (s *PasswordResetService) Request(ctx context.Context, email string, client Client) error {
	email = NormalizeEmail(email)
	if !plausibleEmail(email) || !mail.ValidAddress(email) {
		return ErrInvalidEmail
	}
	a := s.accounts
	limits := networkLimits(LimitPasswordResetRequest, client, s.cfg.RequestLimit, s.cfg.RequestNetworkLimit, passwordResetWindow)
	if err := a.checkLimits(ctx, LimitPasswordResetRequest, limits); err != nil {
		return err
	}
	// Reserve delivery capacity before the recipient's counters are read or
	// written, as signup does: while the queue is full, every request gets
	// the same answer.
	slot, err := s.mail.reserveMail()
	if err != nil {
		return ErrPasswordResetUnavailable
	}
	defer slot.release()
	deliver, err := s.recipientLimits(ctx, email, limits)
	if err != nil || !deliver {
		return err
	}
	token, hash, err := newSessionToken()
	if err != nil {
		return err
	}
	job := passwordResetDelivery{email: email, token: token, hash: hash, requestID: observability.RequestIDFrom(ctx)}
	// The reservation guarantees this send fits. It is handed off even if
	// the request has since been cancelled.
	slot.send(func(ctx context.Context) { s.deliver(ctx, job) })
	return nil
}

// recipientLimits counts one reset email to email: at most one a minute and
// RecipientLimit an hour. It never refuses: past either, or when the
// counters are at their ceiling, no room can be made and the address has no
// counter yet, deliver is false and the email is silently not sent. The
// counters are keyed by the address alone, so members and other addresses are
// counted alike; but a member's two counters are protected from eviction, so
// the mail limit of a member cannot be erased by a flood of other addresses.
// Whether the address belongs to a member is looked up for every address,
// before any counter is written, so the work and the answer are the same for
// both.
func (s *PasswordResetService) recipientLimits(ctx context.Context, email string, own []confirmationLimit) (bool, error) {
	a := s.accounts
	now := a.now()
	member, err := a.hasAccount(ctx, email)
	if err != nil {
		return false, err
	}
	limits := []confirmationLimit{
		{key: rateLimitKey(limitPasswordResetRecipientMinute, email), max: 1, window: passwordResetRecipientCooldown, protected: member},
		{key: rateLimitKey(limitPasswordResetRecipient, email), max: s.cfg.RecipientLimit, window: passwordResetWindow, protected: member},
	}
	full, err := a.roomFor(ctx, LimitPasswordResetRequest, now, limits, own...)
	if err != nil {
		return false, err
	}
	var deliver bool
	var created int64
	err = a.IdentityTx.Do(ctx, func(ctx context.Context) error {
		deliver, created = false, 0
		for _, l := range limits {
			wait, err := a.hitConfirmationLimit(ctx, LimitPasswordResetRequest, l, now, full, &created)
			var ceiling *TooManyError
			if errors.As(err, &ceiling) {
				// At the counters' ceiling, without a row for the address:
				// not sent, with the same answer.
				return nil
			}
			if err != nil {
				return err
			}
			if wait > 0 {
				return nil
			}
		}
		deliver = true
		return nil
	})
	if err != nil {
		return false, err
	}
	a.ceiling.added(tableRateLimits, LimitPasswordResetRequest, created)
	return deliver, nil
}

// deliver runs in the delivery worker, after the request was answered. It
// stores the link for the member whose address it is, if any, sends the
// email in the member's language, then retires the member's earlier links
// once the mail server has accepted the new one; when the send fails, it
// deletes the new link and leaves the earlier ones working. An address with
// no member gets nothing, and nothing is stored or logged for it.
func (s *PasswordResetService) deliver(ctx context.Context, job passwordResetDelivery) {
	ctx = observability.WithRequestID(ctx, job.requestID)
	log := observability.FromContext(ctx)
	reset, lang, err := s.issue(ctx, job)
	if errors.Is(err, store.ErrNotFound) {
		return
	}
	if err == nil {
		// The SMTP sender applies its configured timeout from this point.
		if err = s.mail.sender.Send(ctx, s.message(job, lang)); err != nil {
			s.discard(ctx, reset, job.hash)
		}
	}
	attrs := resetAttrs(reset)
	switch {
	case errors.Is(err, context.Canceled):
	case err != nil:
		log.LogAttrs(ctx, slog.LevelError, "password reset delivery failed", append(attrs, observability.Err(err))...)
	default:
		s.supersede(ctx, reset, job.hash)
		log.LogAttrs(ctx, slog.LevelInfo, "password reset email sent", attrs...)
	}
}

// resetAttrs are the ids a log line about a link carries: none before the
// link is stored.
func resetAttrs(reset store.PasswordReset) []slog.Attr {
	if reset.MemberID == uuid.Nil {
		return nil
	}
	return []slog.Attr{
		slog.String(observability.KeyHouseholdID, reset.HouseholdID.String()),
		slog.String(observability.KeyMemberID, reset.MemberID.String()),
	}
}

// issue finds the member whose live credential has the delivery's address,
// then stores the link for them and reads their language, in one household
// transaction that holds the member's row: a removal under way is waited
// for, and then no link is stored. store.ErrNotFound when no current member
// has the address. It has its own bounded budget, like the lookups of the
// other emails: the SMTP send that follows gets its configured timeout from
// a fresh start.
func (s *PasswordResetService) issue(ctx context.Context, job passwordResetDelivery) (store.PasswordReset, string, error) {
	ctx, cancel := context.WithTimeout(ctx, mailLookupTimeout)
	defer cancel()
	a := s.accounts
	var cred store.Credential
	err := a.IdentityTx.Do(lookup.WithEmail(ctx, job.email), func(ctx context.Context) error {
		var err error
		cred, err = a.Credentials.FindByEmail(ctx, job.email)
		return err
	})
	if err != nil {
		return store.PasswordReset{}, "", err
	}
	var (
		reset store.PasswordReset
		lang  string
	)
	err = a.HouseholdTx.Do(tenant.With(ctx, cred.HouseholdID), func(ctx context.Context) error {
		var err error
		if reset, err = s.resets.Issue(ctx, cred.MemberID, job.hash, s.cfg.Lifetime); err != nil {
			return err
		}
		m, err := a.Members.Get(ctx, cred.MemberID)
		lang = m.Language
		return err
	})
	if err != nil {
		return store.PasswordReset{}, "", err
	}
	return reset, lang, nil
}

// discard deletes a link whose email will not be sent. It runs even when the
// worker is stopping; a failure is logged at Warn (the link then simply runs
// out).
func (s *PasswordResetService) discard(ctx context.Context, reset store.PasswordReset, hash []byte) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), passwordResetCleanupTimeout)
	defer cancel()
	err := s.accounts.IdentityTx.Do(lookup.WithPasswordReset(ctx, hash), func(ctx context.Context) error {
		return s.resets.Discard(ctx, hash)
	})
	if err != nil {
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "unsent password reset link not deleted",
			append(resetAttrs(reset), observability.Err(err))...)
	}
}

// supersede retires the member's earlier links, once the mail server has
// accepted the new one. It runs even when the worker is stopping; a failure
// is logged at Warn (the earlier links then run out on their own).
func (s *PasswordResetService) supersede(ctx context.Context, reset store.PasswordReset, hash []byte) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), passwordResetCleanupTimeout)
	defer cancel()
	err := s.accounts.HouseholdTx.Do(tenant.With(ctx, reset.HouseholdID), func(ctx context.Context) error {
		_, err := s.resets.Supersede(ctx, hash)
		return err
	})
	if err != nil {
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "earlier password reset links not retired",
			append(resetAttrs(reset), observability.Err(err))...)
	}
}

// message is the reset email in the member's saved language. It carries no
// text anyone typed, and states how long the link works: in hours when the
// lifetime is a whole number of them, in minutes otherwise.
func (s *PasswordResetService) message(job passwordResetDelivery, language string) mail.Message {
	lang := i18n.Match(language)
	body, count := i18n.MailPasswordResetBodyMinutes, int(s.cfg.Lifetime/time.Minute)
	if s.cfg.Lifetime%time.Hour == 0 {
		body, count = i18n.MailPasswordResetBodyHours, int(s.cfg.Lifetime/time.Hour)
	}
	return mail.Message{
		To:       job.email,
		Subject:  i18n.Render(lang, i18n.MailPasswordResetSubject, nil),
		Text:     i18n.RenderPlural(lang, body, count, nil),
		Link:     s.mail.origin + "/reset-password#token=" + job.token,
		LinkText: i18n.Render(lang, i18n.MailPasswordResetLink, nil),
	}
}

// Reset uses the link whose token is given to set password as the member's
// new password: in one transaction it uses the link up (and every other link
// of the member), writes the new password verifier, ends every session of
// the member and creates the session it returns. The member's access tokens
// are left as they are, and so are the sign-in counters. Every unusable link
// (unknown, used, replaced, expired, of a removed member) gets
// ErrPasswordResetLink; a password shorter than the rule,
// ErrPasswordTooShort, with the link still usable. A request presenting an
// active session gets ErrPasswordResetSignedIn and changes nothing. After the
// commit, the member's other open windows are sent session.ended.
func (s *PasswordResetService) Reset(ctx context.Context, token, password string, client Client) (SignedIn, error) {
	if _, signedIn := auth.From(ctx); signedIn {
		return SignedIn{}, ErrPasswordResetSignedIn
	}
	a := s.accounts
	limits := networkLimits(LimitPasswordReset, client, confirmationAddressTries, confirmationNetworkTries, confirmationAttemptWindow)
	if err := a.checkLimits(ctx, LimitPasswordReset, limits); err != nil {
		return SignedIn{}, err
	}
	hash, ok := sessionTokenHash(token)
	if !ok {
		return SignedIn{}, ErrPasswordResetLink
	}
	var reset store.PasswordReset
	err := a.IdentityTx.Do(lookup.WithPasswordReset(ctx, hash), func(ctx context.Context) error {
		var err error
		reset, err = s.resets.Find(ctx, hash)
		return err
	})
	if errors.Is(err, store.ErrNotFound) {
		return SignedIn{}, ErrPasswordResetLink
	}
	if err != nil {
		return SignedIn{}, err
	}
	// Only a known, live link can add a counter. The canonical decoded hash
	// is the key, so other encodings of a token cannot start a new one.
	perToken := confirmationLimit{key: rateLimitKey(limitPasswordResetToken, string(hash)), max: confirmationTokenAttempts, window: confirmationAttemptWindow, protected: true}
	if err := a.checkLimits(ctx, LimitPasswordReset, []confirmationLimit{perToken}); err != nil {
		return SignedIn{}, err
	}
	if err := checkNewPassword(password); err != nil {
		return SignedIn{}, err
	}
	release, err := a.admit(ctx, LimitPasswordReset, client.Address)
	if err != nil {
		return SignedIn{}, err
	}
	passwordHash, err := a.Passwords.Hash(ctx, password)
	release()
	if err != nil {
		return SignedIn{}, err
	}
	sessionToken, sessionHash, err := newSessionToken()
	if err != nil {
		return SignedIn{}, err
	}
	now := a.now()
	var me Me
	err = s.resetTx.DoPasswordReset(tenant.With(ctx, reset.HouseholdID), func(ctx context.Context) error {
		// Holds the member's row before the link's, then ends every
		// session; a removal racing this waits, or makes it refuse here.
		if err := s.resets.Redeem(ctx, reset.MemberID, hash, passwordHash); errors.Is(err, store.ErrNotFound) {
			return ErrPasswordResetLink
		} else if err != nil {
			return err
		}
		if err := a.Sessions.Create(ctx, store.Session{
			TokenHash: sessionHash, MemberID: reset.MemberID, CreatedAt: now, LastUsedAt: now, ExpiresAt: now.Add(SessionLifetime),
		}); err != nil {
			return err
		}
		var err error
		me, err = a.load(ctx, reset.MemberID, nil)
		return err
	})
	if err != nil {
		return SignedIn{}, err
	}
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "password reset",
		slog.String(observability.KeyHouseholdID, reset.HouseholdID.String()), slog.String(observability.KeyMemberID, reset.MemberID.String()))
	// Every session of the member is gone: their other windows drop to
	// sign-in now rather than at their next check. The new session has no
	// connection yet: this browser has not had its answer.
	a.publish(ctx, events.ToMember(reset.HouseholdID, reset.MemberID), events.Message{Type: events.TypeSessionEnded})
	return SignedIn{Me: me, Token: sessionToken}, nil
}
