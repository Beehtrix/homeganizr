package service

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/lookup"
	"github.com/homeganizr/homeganizr/backend/internal/mail"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/store"
	"golang.org/x/text/language"
)

const (
	limitRequestConfirmation = "request_household_confirmation"
	limitConfirmHousehold    = "confirm_household"
	limitConfirmationToken   = "confirm_household_token"
	limitRecipient           = "confirmation_recipient"

	recipientCooldown         = time.Minute
	confirmationAttemptWindow = time.Hour
	confirmationTokenAttempts = 10
	confirmationAddressTries  = 20
	confirmationNetworkTries  = 200

	mailQueueCapacity = 16
	mailLookupTimeout = 30 * time.Second
)

var (
	ErrConfirmationUnavailable = errors.New("household confirmation delivery is temporarily unavailable")
	ErrConfirmationLink        = errors.New("household confirmation link is unusable")
	ErrConfirmationPassword    = errors.New("household confirmation password does not match")
	ErrConfirmationSignedIn    = errors.New("household confirmation requires signing out")
)

type ConfirmationTransactor interface {
	DoConfirmation(ctx context.Context, tokenHash []byte, fn func(ctx context.Context) error) error
}

// ConfirmationSender delivers a rendered email.
type ConfirmationSender interface {
	Send(ctx context.Context, message mail.Message) error
}

type confirmationDelivery struct {
	email, token, language, requestID string
}

// mailJob is one delivery in the queue: what the worker runs for it.
type mailJob func(ctx context.Context)

// Confirmations handles the public signup flow and the bounded delivery
// queue that every email of the app goes through (signup, invites).
type Confirmations struct {
	accounts *AccountService
	sender   ConfirmationSender
	origin   string
	stopping <-chan struct{}
	jobs     chan mailJob
	slots    chan struct{}
}

func NewConfirmations(ctx context.Context, accounts *AccountService, sender ConfirmationSender, origin string) *Confirmations {
	return &Confirmations{
		accounts: accounts, sender: sender, origin: origin, stopping: ctx.Done(),
		jobs:  make(chan mailJob, mailQueueCapacity),
		slots: make(chan struct{}, mailQueueCapacity),
	}
}

// mailSlot is a reserved place in the delivery queue. Exactly one of send
// and release uses it up; release after send does nothing.
type mailSlot struct {
	queue *Confirmations
	used  bool
}

// reserveMail takes a place in the delivery queue before anything about the
// recipient is read or written, so every request sees the same overload
// answer while the queue is full: ErrConfirmationUnavailable.
func (s *Confirmations) reserveMail() (*mailSlot, error) {
	if s == nil || s.sender == nil {
		return nil, ErrConfirmationUnavailable
	}
	select {
	case <-s.stopping:
		return nil, ErrConfirmationUnavailable
	default:
	}
	select {
	case s.slots <- struct{}{}:
		return &mailSlot{queue: s}, nil
	default:
		return nil, ErrConfirmationUnavailable
	}
}

// send hands a committed job to the worker. The reservation guarantees it
// fits, so it never blocks; it is handed off even if the request has since
// been cancelled.
func (m *mailSlot) send(job mailJob) {
	m.used = true
	m.queue.jobs <- job
}

// release gives the place back when nothing was sent.
func (m *mailSlot) release() {
	if !m.used {
		m.used = true
		<-m.queue.slots
	}
}

func (s *Confirmations) Request(ctx context.Context, in NewHousehold) error {
	a := s.accounts
	details, err := a.validateHousehold(in)
	if err != nil {
		return err
	}
	// details.Email is a stored form (StoredEmail), which mail can be sent
	// to (mail.ValidAddress is its last check; the test over every code point
	// holds every output to it).
	limits := networkLimits(limitRequestConfirmation, in.Client, a.cfg.CreationLimit, a.cfg.CreationNetworkLimit, a.cfg.CreationWindow)
	if err := a.checkLimits(ctx, limitRequestConfirmation, limits); err != nil {
		return err
	}
	release, err := a.admit(ctx, limitRequestConfirmation, in.Client.Address)
	if err != nil {
		return err
	}
	details.PasswordHash, err = a.Passwords.Hash(ctx, in.Password)
	release()
	if err != nil {
		return err
	}
	// Reserve delivery capacity before reading or writing the recipient counter.
	// Every request sees the same overload response while the queue is full.
	slot, err := s.reserveMail()
	if err != nil {
		return err
	}
	defer slot.release()

	token, hash, err := newSessionToken()
	if err != nil {
		return err
	}
	now := a.now()
	// Any address that passes the shape check is typed by whoever asks: its
	// counter is not protected, whether or not a member has it.
	recipient := confirmationLimit{key: rateLimitKey(limitRecipient, details.Email), max: 1, window: recipientCooldown}
	full, err := a.roomFor(ctx, limitRequestConfirmation, now, []confirmationLimit{recipient}, limits...)
	if err != nil {
		return err
	}
	delivery := false
	var created int64
	err = a.IdentityTx.Do(lookup.WithEmail(lookup.WithConfirmation(ctx, hash), details.Email), func(ctx context.Context) error {
		retry, err := a.hitConfirmationLimit(ctx, limitRequestConfirmation, recipient, now, full, &created)
		if err != nil || retry > 0 {
			return err
		}
		delivery = true
		return a.PendingConfirmations.Create(ctx, hash, details)
	})
	if err != nil || !delivery {
		return err
	}
	a.ceiling.added(tableRateLimits, limitRequestConfirmation, created)
	// The reservation guarantees this send fits. Only the password hash has
	// reached storage, and delivery jobs carry no password at all. Hand off a
	// committed job even if the request has since been canceled.
	job := confirmationDelivery{details.Email, token, details.Language, observability.RequestIDFrom(ctx)}
	slot.send(func(ctx context.Context) { s.deliver(ctx, job) })
	return nil
}

func (s *Confirmations) Run(ctx context.Context) {
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case job := <-s.jobs:
			job(ctx)
			<-s.slots
		}
	}
}

// hasAccount tells the delivery worker whether an address already belongs to
// a member, with its own bounded budget for the lookup: the SMTP send that
// follows gets its configured timeout from a fresh start.
func (s *Confirmations) hasAccount(ctx context.Context, email string) (bool, error) {
	lookupCtx, cancel := context.WithTimeout(ctx, mailLookupTimeout)
	defer cancel()
	a := s.accounts
	var used bool
	err := a.IdentityTx.Do(lookup.WithEmail(lookupCtx, email), func(ctx context.Context) error {
		_, err := a.Credentials.FindByEmail(ctx, email)
		used = err == nil
		if errors.Is(err, store.ErrNotFound) {
			return nil
		}
		return err
	})
	return used, err
}

func (s *Confirmations) deliver(ctx context.Context, job confirmationDelivery) {
	ctx = observability.WithRequestID(ctx, job.requestID)
	used, err := s.hasAccount(ctx, job.email)
	if err == nil {
		// The SMTP sender applies its configured timeout from this point.
		err = s.sender.Send(ctx, s.message(job, used))
	}
	log := observability.FromContext(ctx)
	switch {
	case errors.Is(err, context.Canceled):
	case err != nil:
		log.LogAttrs(ctx, slog.LevelError, "household confirmation delivery failed", observability.Err(err))
	default:
		log.LogAttrs(ctx, slog.LevelInfo, "household confirmation email sent")
	}
}

func (s *Confirmations) message(job confirmationDelivery, used bool) mail.Message {
	lang := i18n.Match(job.language)
	subject, body, linkText := i18n.MailConfirmationSubject, i18n.MailConfirmationBody, i18n.MailConfirmationLink
	link := s.origin + "/confirm#token=" + job.token
	if used {
		subject, body, linkText = i18n.MailExistingAccountSubject, i18n.MailExistingAccountBody, i18n.MailExistingAccountLink
		link = s.origin + "/signin"
	}
	return mail.Message{
		To: job.email, Link: link,
		Subject: i18n.Render(lang, subject, nil), Text: i18n.Render(lang, body, nil),
		LinkText: i18n.Render(lang, linkText, nil),
		LinkLine: linkLine(lang, linkText, link),
	}
}

// linkLine renders the plain-text line that carries a link in the member's
// language, so each catalogue can place punctuation before the colon itself.
func linkLine(lang language.Tag, linkText i18n.MessageID, link string) string {
	label := i18n.Render(lang, linkText, nil)
	return i18n.Render(lang, i18n.MailLinkLine, i18n.Data{"Text": label, "Link": link})
}

func (s *Confirmations) Confirm(ctx context.Context, token, password string, client Client) (SignedIn, error) {
	if _, signedIn := auth.From(ctx); signedIn {
		return SignedIn{}, ErrConfirmationSignedIn
	}
	a := s.accounts
	if !a.CreationOpen() {
		return SignedIn{}, ErrCreationClosed
	}
	limits := networkLimits(limitConfirmHousehold, client, confirmationAddressTries, confirmationNetworkTries, confirmationAttemptWindow)
	if err := a.checkLimits(ctx, limitConfirmHousehold, limits); err != nil {
		return SignedIn{}, err
	}
	hash, ok := sessionTokenHash(token)
	if !ok {
		return SignedIn{}, ErrConfirmationLink
	}
	pending, err := s.pending(ctx, hash)
	if err != nil {
		return SignedIn{}, err
	}

	release, err := a.admit(ctx, limitConfirmHousehold, client.Address)
	if err != nil {
		return SignedIn{}, err
	}
	// Only a known, unexpired token can add a counter. Use the canonical
	// decoded hash so alternate encodings cannot start a new counter.
	perToken := confirmationLimit{key: rateLimitKey(limitConfirmationToken, string(hash)), max: confirmationTokenAttempts, window: confirmationAttemptWindow, protected: true}
	tokenHits, err := a.countLimits(ctx, limitConfirmHousehold, []confirmationLimit{perToken})
	if err != nil {
		release()
		return SignedIn{}, err
	}
	ok, err = a.Passwords.Verify(ctx, password, pending.PasswordHash)
	release()
	if err != nil {
		// The password was never compared (a wait for a hashing slot that
		// timed out): the try is given back on the link's own count, so that
		// timeouts do not lock the link. The address and the network stay
		// counted.
		a.giveBackLimits(ctx, tokenHits)
		return SignedIn{}, err
	}
	if !ok {
		return SignedIn{}, ErrConfirmationPassword
	}
	result, err := a.completeHousehold(ctx, hash, pending.PendingConfirmationDetails)
	if errors.Is(err, store.ErrNotFound) || errors.Is(err, store.ErrEmailInUse) {
		return SignedIn{}, ErrConfirmationLink
	}
	return result, err
}

func (s *Confirmations) pending(ctx context.Context, hash []byte) (store.PendingConfirmation, error) {
	a := s.accounts
	var pending store.PendingConfirmation
	err := a.IdentityTx.Do(lookup.WithConfirmation(ctx, hash), func(ctx context.Context) error {
		var err error
		pending, err = a.PendingConfirmations.Get(ctx, hash)
		return err
	})
	if errors.Is(err, store.ErrNotFound) {
		return store.PendingConfirmation{}, ErrConfirmationLink
	}
	return pending, err
}

type confirmationLimit struct {
	key    []byte
	max    int
	window time.Duration
	// protected: the key names something that exists (a household, a live
	// link), so its row is never evicted (ceiling.go). It counts against the
	// ceiling and needs room like any other.
	protected bool
}

func networkLimits(namespace string, client Client, addressMax, networkMax int, window time.Duration) []confirmationLimit {
	limits := make([]confirmationLimit, 0, 2)
	if client.Network != "" {
		limits = append(limits, confirmationLimit{key: rateLimitKey(namespace+"_network", client.Network), max: networkMax, window: window})
	}
	return append(limits, confirmationLimit{key: rateLimitKey(namespace, client.Address), max: addressMax, window: window})
}

func (s *AccountService) checkLimits(ctx context.Context, limit string, limits []confirmationLimit) error {
	_, err := s.countLimits(ctx, limit, limits)
	return err
}

// countLimits is checkLimits that also returns each hit it counted with the
// start of its window, so that it can be given back (giveBackLimits). A
// refusal returns no hits: that try stays counted.
func (s *AccountService) countLimits(ctx context.Context, limit string, limits []confirmationLimit) ([]rateLimitHit, error) {
	now := s.now()
	full, err := s.roomFor(ctx, limit, now, limits)
	if err != nil {
		return nil, err
	}
	var retry time.Duration
	var created int64
	var hits []rateLimitHit
	err = s.IdentityTx.Do(ctx, func(ctx context.Context) error {
		hits, retry, created = nil, 0, 0
		for _, l := range limits {
			wait, start, err := s.hitLimit(ctx, limit, l, now, full, &created)
			if err != nil {
				return err
			}
			if wait > 0 {
				retry = wait
				break
			}
			hits = append(hits, rateLimitHit{l.key, start})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.ceiling.added(tableRateLimits, limit, created)
	if retry > 0 {
		return nil, &TooManyError{Limit: limit, RetryAfter: retry}
	}
	return hits, nil
}

// giveBackLimits takes back hits counted by countLimits for a try that never
// reached its check. It runs even when the request has been cancelled,
// within settleTimeout; a failure is logged at Warn, and the try
// then stays counted.
func (s *AccountService) giveBackLimits(ctx context.Context, hits []rateLimitHit) {
	if len(hits) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), settleTimeout)
	defer cancel()
	err := s.IdentityTx.Do(ctx, func(ctx context.Context) error {
		for _, h := range hits {
			if err := s.RateLimits.GiveBack(ctx, h.key, h.start); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "confirmation try not given back", observability.Err(err))
	}
}

func (s *AccountService) hitConfirmationLimit(ctx context.Context, scope string, limit confirmationLimit, now time.Time, full bool, created *int64) (time.Duration, error) {
	wait, _, err := s.hitLimit(ctx, scope, limit, now, full, created)
	return wait, err
}

// hitLimit is hitConfirmationLimit that also returns the start of the window
// the hit was counted in, so that it can be given back
// (RateLimitRepository.GiveBack).
func (s *AccountService) hitLimit(ctx context.Context, scope string, limit confirmationLimit, now time.Time, full bool, created *int64) (time.Duration, time.Time, error) {
	var w store.RateWindow
	var err error
	if full {
		// The flow is full and no room could be made (roomFor): only a
		// counter that exists is counted, protected or not.
		w, err = s.RateLimits.HitExisting(ctx, limit.key, now, limit.window)
		if errors.Is(err, store.ErrNotFound) {
			return 0, time.Time{}, &TooManyError{Limit: scope, RetryAfter: s.ceiling.retryAfter(now)}
		}
	} else {
		w, err = s.RateLimits.Hit(ctx, limit.key, scope, limit.protected, now, limit.window)
		if err == nil && w.Created {
			*created += 1
		}
	}
	if err != nil {
		return 0, time.Time{}, err
	}
	if w.Hits <= limit.max {
		return 0, w.Start, nil
	}
	return max(time.Second, w.Start.Add(limit.window).Sub(now)), w.Start, nil
}
