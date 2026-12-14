package service

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"golang.org/x/text/language"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/device"
	"github.com/homeganizr/homeganizr/backend/internal/events"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/lookup"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/tenant"
)

// Transactor runs fn in one database transaction: the household transactor
// (scoped to the context's tenant) or the identity transactor.
type Transactor interface {
	Do(ctx context.Context, fn func(ctx context.Context) error) error
}

// Why a request about an account is refused. The handler turns each into
// its answer; none of them is a failure of the server.
var (
	ErrCreationClosed     = errors.New("household creation is closed on this deployment")
	ErrInvalidName        = errors.New("the name is empty once trimmed or shows no visible character")
	ErrNameTooLong        = errors.New("the name is longer than 80 characters")
	ErrNameUnusable       = errors.New("the name holds control characters")
	ErrInvalidEmail       = errors.New("the email is not an email address")
	ErrPasswordTooShort   = errors.New("the password is shorter than 10 characters")
	ErrPasswordTooLong    = errors.New("the password is longer than 256 characters")
	ErrInvalidTimeZone    = errors.New("the time zone is not one the server can load")
	ErrInvalidCredentials = errors.New("the email and password do not go together")
)

// Which limit refused a request (TooManyError.Limit).
const (
	LimitSignIn     = "sign_in"     // too many wrong sign-in tries
	LimitPreview    = "preview"     // too many schedule previews from one member
	LimitRoomWrites = "room_writes" // too many changes to rooms from one member
	LimitTaskWrites = "task_writes" // too many changes to tasks from one member
)

// TooManyError refuses a request for a while: too many tries or requests.
type TooManyError struct {
	Limit      string
	RetryAfter time.Duration
}

func (e *TooManyError) Error() string { return "refused for a while: too many requests" }

// Wait is how long the client is asked to wait, for a caller that cannot
// name this package's type (the agent endpoint's gate).
func (e *TooManyError) Wait() time.Duration { return e.RetryAfter }

// The rules for names and passwords (docs/product.md, "Joining and signing
// in"), counted in characters, not bytes.
const (
	maxNameChars     = 80
	minPasswordChars = 10
	maxPasswordChars = 256
	maxEmailChars    = 254
)

// Sessions (docs/product.md, "Staying signed in"; docs/tenancy.md, "How long
// a session lasts, and how many"): a session lasts SessionLifetime after its
// last use, and each use pushes the end back, but never past SessionMaxLife
// after the session started (sessions.created_at, which nothing updates). The
// end is written at most once per SessionRenewEvery, not on every request.
// Neither length is a setting.
const (
	SessionLifetime = 30 * 24 * time.Hour
	// SessionMaxLife is auth.SessionMaxLife, the one place the absolute length
	// is written: the database check that ends a request holds a session to
	// it too, and no SQL names it.
	SessionMaxLife    = auth.SessionMaxLife
	SessionRenewEvery = time.Hour
	sessionTokenBytes = 32
)

// sessionEnd is when a session that started at born and is used at now ends:
// SessionLifetime after now, or SessionMaxLife after born, whichever is
// earlier.
func sessionEnd(born, now time.Time) time.Time {
	end, last := now.Add(SessionLifetime), born.Add(SessionMaxLife)
	if last.Before(end) {
		return last
	}
	return end
}

// sessionOver tells whether a session that started at born, and ends at
// expiresAt, is over at now: unused for SessionLifetime, or older than
// SessionMaxLife, whatever expiresAt says (a row an earlier version wrote
// may carry an end past it).
func sessionOver(born, expiresAt, now time.Time) bool {
	return !now.Before(expiresAt) || !now.Before(born.Add(SessionMaxLife))
}

// MemberColours are the colour markers, in the order they are handed out.
var MemberColours = []string{"magenta", "yellow", "lime", "violet", "sky"}

// Languages are the languages a member can choose; the first is the default.
var Languages = []string{"en", "fr", "es"}

// TimeFormats are the time formats a member can choose: times of day on a
// 12-hour clock, or on a 24-hour clock.
var TimeFormats = []string{string(i18n.H12), string(i18n.H24)}

// ErrInvalidTimeFormat is a time format that is not one of TimeFormats.
var ErrInvalidTimeFormat = errors.New("the time format is not one the app knows")

// EffectiveTimeFormat is the time format in effect for member m: the one
// they chose, or while they have chosen none, the one of their language
// (12-hour in English, 24-hour in French and Spanish).
func EffectiveTimeFormat(m store.Member) i18n.TimeFormat {
	return timeFormatFor(m.TimeFormat, m.Language)
}

// timeFormatFor is the time format in effect for a member who chose chosen
// ("" for none) and reads language.
func timeFormatFor(chosen, lang string) i18n.TimeFormat {
	if slices.Contains(TimeFormats, chosen) {
		return i18n.TimeFormat(chosen)
	}
	tag, err := language.Parse(lang)
	if err != nil {
		tag = i18n.English
	}
	return i18n.DefaultTimeFormat(tag)
}

// Log keys of the account lines.
const (
	keyTimeFormat         = "time_format"
	keyLimit              = "limit"
	keyPauseMS            = "pause_ms"
	keySweptConfirmations = "swept_confirmations"
	keySweptResets        = "swept_password_resets"
	keySweptSessions      = "swept_sessions"
	keySweptThrottles     = "swept_throttles"
	keySweptRateLimits    = "swept_rate_limits"
)

// AccountConfig is what the operator decides.
type AccountConfig struct {
	// CreationOpen lets anyone who reaches the app create a household.
	CreationOpen bool
	// CreationLimit confirmation emails may be requested from one network address per
	// CreationWindow, and CreationNetworkLimit from one IPv6 /48.
	CreationLimit        int
	CreationNetworkLimit int
	CreationWindow       time.Duration
	// EmailLimit wrong sign-in tries for one email, from every address
	// together, within EmailWindow pause that email (the ceiling; see
	// throttle.go).
	EmailLimit  int
	EmailWindow time.Duration
	// NetworkLimit wrong sign-in tries from one IPv6 /48 within
	// NetworkWindow pause that /48 (see throttle.go).
	NetworkLimit int
	// MaxCounterRows is the ceiling on the rows of each counter table
	// (ceiling.go).
	MaxCounterRows int64
	// SweepInterval is how often the sweep runs (Sweeper): how long a
	// refusal at the ceiling may last at most, and how often, at most,
	// reaching it is logged.
	SweepInterval time.Duration
}

// AccountDeps are the account service's collaborators.
type AccountDeps struct {
	Households           store.HouseholdRepository
	Members              store.MemberRepository
	Credentials          store.CredentialRepository
	Sessions             store.SessionRepository
	Throttles            store.ThrottleRepository
	RateLimits           store.RateLimitRepository
	PendingConfirmations store.PendingConfirmationRepository
	ConfirmationTx       ConfirmationTransactor
	// PasswordResets is swept with the rest; nil sweeps none.
	PasswordResets store.PasswordResetRepository
	// Devices remembers the browsers that signed in (devices.go); nil
	// remembers none, and a session then belongs to no device.
	Devices store.DeviceRepository
	// HouseholdTx scopes household work to the context's tenant; IdentityTx
	// runs the lookups made before a household is known.
	HouseholdTx Transactor
	IdentityTx  Transactor
	Passwords   *Passwords
	Now         func() time.Time
	// Events delivers what changed to the open screens. Nil publishes
	// nothing.
	Events events.Publisher
}

// AccountService creates households, signs members in and out, and tells
// who a session belongs to.
type AccountService struct {
	AccountDeps
	cfg     AccountConfig
	ceiling *counterCeiling
	// hashingWarn keeps the hashing queue's refusals to a few Warns, however
	// many there are.
	hashingWarn *warnLimiter
	// legacySweptAt is when the counters without an end were last swept
	// (nanoseconds since the Unix epoch; 0 for not yet in this process).
	legacySweptAt atomic.Int64
	// firstSweepAt is when this process first swept (nanoseconds since the
	// Unix epoch; 0 for not yet), and sweeps how many it has run.
	firstSweepAt atomic.Int64
	sweeps       atomic.Int64
}

// NewAccountService returns the service.
func NewAccountService(deps AccountDeps, cfg AccountConfig) *AccountService {
	return &AccountService{
		AccountDeps: deps, cfg: cfg,
		ceiling:     newCounterCeiling(cfg.MaxCounterRows, cfg.SweepInterval),
		hashingWarn: newWarnLimiter(hashingWarnEvery),
	}
}

// Client is the network a request comes from, in the forms limits are kept
// by.
type Client struct {
	// Address is the address (clientaddr.Key): an IPv4 address, or an IPv6
	// address's /64.
	Address string
	// Network is its wider network (clientaddr.NetworkKey): an IPv6
	// address's /48, or "" for none.
	Network string
}

// Me is a member, their sign-in email and their household.
type Me struct {
	Member    store.Member
	Email     string
	Household store.Household
}

// SignedIn is a new session: the member, and the session's secret value,
// for the device alone (only its hash is stored).
type SignedIn struct {
	Me    Me
	Token string
}

// NewHousehold is what creating a household takes.
type NewHousehold struct {
	Name     string
	Email    string
	Password string
	TimeZone string
	// Language is the request's language, which becomes the member's.
	Language string
	// Client is the network the request came from.
	Client Client
}

// CreationOpen reports whether anyone may create a household here.
func (s *AccountService) CreationOpen() bool { return s.cfg.CreationOpen }

// now is the service's clock, to the microsecond: the precision the
// database keeps, so that what is saved reads back equal.
func (s *AccountService) now() time.Time { return s.Now().Truncate(time.Microsecond) }

func (s *AccountService) validateHousehold(in NewHousehold) (store.PendingConfirmationDetails, error) {
	if !s.cfg.CreationOpen {
		return store.PendingConfirmationDetails{}, ErrCreationClosed
	}
	name, err := cleanPersonName(in.Name)
	if err != nil {
		return store.PendingConfirmationDetails{}, err
	}
	email, err := StoredEmail(in.Email)
	if err != nil {
		return store.PendingConfirmationDetails{}, err
	}
	if err := checkNewPassword(in.Password); err != nil {
		return store.PendingConfirmationDetails{}, err
	}
	if !ValidTimeZone(in.TimeZone) {
		return store.PendingConfirmationDetails{}, ErrInvalidTimeZone
	}
	return store.PendingConfirmationDetails{
		Name: name, Email: email, Language: supportedLanguage(in.Language), TimeZone: in.TimeZone,
	}, nil
}

// cleanPersonName is a person's name as it is stored: trimmed, 1 to 80
// characters with at least one visible base and no control character. The
// same rule for a household's first member and an invited one.
func cleanPersonName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	switch n := utf8.RuneCountInString(name); {
	case n < 1:
		return "", ErrInvalidName
	case n > maxNameChars:
		return "", ErrNameTooLong
	}
	if strings.ContainsFunc(name, unusableInName) {
		return "", ErrNameUnusable
	}
	if !strings.ContainsFunc(name, func(r rune) bool {
		// Marks and private-use characters can accompany a visible base.
		return visibleInName(r) && !unicode.In(r, unicode.M, unicode.Co)
	}) {
		return "", ErrInvalidName
	}
	return name, nil
}

// checkNewPassword applies the rule for a password a person chooses: 10 to
// 256 characters, counted as characters, with no other rule.
func checkNewPassword(password string) error {
	switch n := utf8.RuneCountInString(password); {
	case n < minPasswordChars:
		return ErrPasswordTooShort
	case n > maxPasswordChars:
		return ErrPasswordTooLong
	}
	return nil
}

func (s *AccountService) completeHousehold(ctx context.Context, hash []byte, details store.PendingConfirmationDetails) (SignedIn, error) {
	now := s.now()
	token, tokenHash, err := newSessionToken()
	if err != nil {
		return SignedIn{}, err
	}
	householdID, err := uuid.NewV7()
	if err != nil {
		return SignedIn{}, fmt.Errorf("household id: %w", err)
	}
	memberID, err := uuid.NewV7()
	if err != nil {
		return SignedIn{}, fmt.Errorf("member id: %w", err)
	}
	var (
		me    Me
		grant deviceGrant
	)
	err = s.ConfirmationTx.DoConfirmation(tenant.With(ctx, householdID), hash, func(ctx context.Context) error {
		if err := s.PendingConfirmations.Claim(ctx, hash); err != nil {
			return err
		}
		h, err := s.Households.Create(ctx, details.TimeZone, now)
		if err != nil {
			return err
		}
		m, err := s.Members.Create(ctx, store.NewMember{
			ID: memberID, Name: details.Name, Colour: MemberColours[0], Language: details.Language, Owner: true, CreatedAt: now,
		})
		if err != nil {
			return err
		}
		if err := s.Credentials.Create(ctx, store.Credential{MemberID: memberID, Email: details.Email, PasswordHash: details.PasswordHash}, now); err != nil {
			return err
		}
		if grant, err = s.startSession(ctx, memberID, tokenHash, now, nil); err != nil {
			return err
		}
		me = Me{Member: m, Email: details.Email, Household: h}
		return nil
	})
	if err != nil {
		return SignedIn{}, err
	}
	s.sessionStarted(ctx, householdID, memberID, grant)
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "household created",
		slog.String(observability.KeyHouseholdID, householdID.String()), slog.String(observability.KeyMemberID, memberID.String()))
	return SignedIn{Me: me, Token: token}, nil
}

// SignIn signs a member in with their email and password, and starts a new
// session. A wrong password and an unknown email take the same time, write
// the same rows and get the same ErrInvalidCredentials. Too many wrong tries
// (throttle.go) get a *TooManyError until the pause is over, without the
// password being checked and without anything being written; so does a try
// that needs a new counter row when the counter table is full and no room
// can be made in it (ceiling.go: normally room is made by evicting rows),
// and a counted try that finds the hashing queue full (Passwords.Admit).
// The email's own row is protected from eviction when the email has an
// account, which is looked up before any row is created. The email is
// looked up and counted in its stored form (StoredEmail), so every spelling
// of one address is the same account and the same counters. An email that
// has no stored form, which no account can have, counts as a wrong try from
// the network address and gets ErrInvalidEmail.
func (s *AccountService) SignIn(ctx context.Context, email, password string, client Client) (SignedIn, error) {
	email, err := StoredEmail(email)
	unusable := err != nil
	now := s.now()
	// A browser that presents the marker of a device of this email's member
	// signs in on the remembered path, which touches none of the counters
	// below (devices.go). Any other request, whatever it presents, is an
	// ordinary one, with the same statements for an email with an account as
	// for one without.
	if !unusable && len(device.From(ctx).Markers) > 0 {
		if out, handled, err := s.signInRemembered(ctx, email, password, now); handled {
			return out, err
		}
	}
	// Always in this order, widest first, here and below, so two tries
	// cannot wait for each other's locks.
	var keys []throttleKeyed
	if client.Network != "" {
		keys = append(keys, throttleKeyed{name: throttleNetwork, key: throttleKey(throttleNetwork, client.Network),
			rule: throttleRule{threshold: s.cfg.NetworkLimit, window: NetworkWindow}})
	}
	keys = append(keys, throttleKeyed{name: throttleAddress, key: throttleKey(throttleAddress, client.Address), rule: throttleRule{threshold: AddressThreshold}})
	if !unusable {
		// For an unusable email no credential is looked up, and no row is
		// kept for it.
		keys = append(keys,
			throttleKeyed{name: throttlePair, key: throttleKey(throttlePair, email, client.Address), rule: throttleRule{threshold: PairThreshold}},
			throttleKeyed{name: throttleEmail, key: throttleKey(throttleEmail, email), rule: throttleRule{threshold: s.cfg.EmailLimit, window: s.cfg.EmailWindow}},
		)
	}
	// At the ceiling, room is made first, in its own transaction, before the
	// counting transaction takes any lock. full is then true only when no
	// room could be made: the try is refused for lack of it, as it always
	// was.
	full, err := s.roomForThrottles(ctx, keys, now)
	if err != nil {
		return SignedIn{}, err
	}
	if !unusable {
		ctx = lookup.WithEmail(ctx, email)
	}

	var (
		cred          store.Credential
		found         bool
		retry         time.Duration
		before, after []store.Throttle
	)
	err = s.IdentityTx.Do(ctx, func(ctx context.Context) error {
		found = false // a retried transaction starts afresh
		// A first look, locking and writing nothing: a paused try is refused
		// here.
		paused, _, err := s.peek(ctx, keys, now)
		switch {
		case err != nil:
			return err
		case paused > 0:
			retry = paused
			return errPaused
		}
		// Whether the email has an account, before any row is created: the
		// email's own row is protected when it has. The same statement for
		// every email that is usable, known or not.
		if !unusable {
			cred, err = s.Credentials.FindByEmail(ctx, email)
			switch {
			case err == nil:
				found = true
			case errors.Is(err, store.ErrNotFound):
				found = false
			default:
				return err
			}
		}
		for _, k := range keys {
			protected := found && k.name == throttleEmail
			t, err := s.Throttles.Lock(ctx, k.key)
			if errors.Is(err, store.ErrNotFound) {
				// No room could be made: refuse before any row is created,
				// whether or not the email has an account.
				if full {
					return errCountersFull
				}
				var created bool
				t, created, err = s.Throttles.Create(ctx, k.key, protected)
				if created {
					s.ceiling.added(tableThrottles, noNamespace, 1)
				}
			}
			if err != nil {
				return err
			}
			if d := pausedFor(t, now); d > 0 {
				// Paused since the first look. The transaction is rolled
				// back, so nothing this try wrote stays.
				retry = d
				return errPaused
			}
			before = append(before, t)
		}
		for i, k := range keys {
			t := countTry(before[i], now, k.rule)
			// The email's row is a member's exactly when the email has an
			// account: promoted here when the account came after the row,
			// demoted when it is gone.
			t.Protected = found && k.name == throttleEmail
			if d := pausedFor(t, now); d > 0 {
				observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "sign-in tries paused",
					slog.String(keyLimit, k.name), observability.Millis(keyPauseMS, d))
			}
			if err := s.Throttles.Save(ctx, t, now); err != nil {
				return err
			}
			after = append(after, t)
		}
		return nil
	})
	switch {
	case errors.Is(err, errPaused):
		return SignedIn{}, &TooManyError{Limit: LimitSignIn, RetryAfter: retry}
	case errors.Is(err, errCountersFull):
		return SignedIn{}, &TooManyError{Limit: LimitSignIn, RetryAfter: s.ceiling.retryAfter(now)}
	case err != nil:
		return SignedIn{}, err
	case unusable:
		return SignedIn{}, ErrInvalidEmail
	}

	// Admitted to the hashing queue only once counted. A try the queue
	// refuses never reaches the password check, so it is given back to the
	// member's own keys (the pair and the email), and a member retrying
	// during a flood is not paused by it; it stays counted on the address and
	// the network, so a flood pauses its own networks.
	release, err := s.admit(ctx, LimitSignIn, client.Address)
	if err != nil {
		if gerr := s.settleBounded(ctx, keys, before, after, now); gerr != nil {
			return SignedIn{}, gerr
		}
		return SignedIn{}, err
	}
	// The password is checked outside any transaction: hashing is slow, and
	// must not hold a connection or a lock.
	if !found {
		err := s.Passwords.VerifyNobody(ctx, password)
		release()
		if err != nil {
			return SignedIn{}, s.giveBackUnchecked(ctx, keys, before, after, now, err)
		}
		return SignedIn{}, ErrInvalidCredentials
	}
	ok, err := s.Passwords.Verify(ctx, password, cred.PasswordHash)
	release()
	if err != nil {
		return SignedIn{}, s.giveBackUnchecked(ctx, keys, before, after, now, err)
	}
	if !ok {
		return SignedIn{}, ErrInvalidCredentials
	}

	token, tokenHash, err := newSessionToken()
	if err != nil {
		return SignedIn{}, err
	}
	ctx = auth.With(ctx, auth.Identity{MemberID: cred.MemberID, HouseholdID: cred.HouseholdID, SessionKey: tokenHash})
	var (
		me    Me
		grant deviceGrant
	)
	err = s.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		// The member may have been removed since their credentials were
		// read: their credentials are gone with them, so the try is refused
		// as for a wrong password, and no session names them. The row is
		// held to take turns with the member's other sign-ins, which count
		// their devices (startSession), and before the credential, as a
		// reset takes them.
		if err := s.holdForSession(ctx, cred.MemberID); errors.Is(err, store.ErrNotFound) {
			return ErrInvalidCredentials
		} else if err != nil {
			return err
		}
		// The password may have been changed (a reset) since it was
		// checked: the old password no longer opens a session, so the try
		// is refused as for a wrong password. Holding the credential until
		// commit makes a reset that starts now wait, and then end this
		// session with the others.
		if err := s.Credentials.HoldVerifier(ctx, cred.MemberID, cred.PasswordHash); errors.Is(err, store.ErrNotFound) {
			return ErrInvalidCredentials
		} else if err != nil {
			return err
		}
		var err error
		if grant, err = s.startSession(ctx, cred.MemberID, tokenHash, now, nil); err != nil {
			return err
		}
		me, err = s.load(ctx, cred.MemberID)
		return err
	})
	if err != nil {
		// Refused here as for a wrong password (removed, or the password
		// changed since it was checked), the try stays counted, as a wrong
		// password's does. Any other failure (the database, the client
		// gone) says nothing against the password: the try is given back.
		if !errors.Is(err, ErrInvalidCredentials) {
			s.settleRight(ctx, cred, keys, before, after, now)
		}
		return SignedIn{}, err
	}
	// The session is committed: the sign-in has succeeded, whatever becomes
	// of giving the try back.
	s.settleRight(ctx, cred, keys, before, after, now)
	s.sessionStarted(ctx, cred.HouseholdID, cred.MemberID, grant)
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "member signed in",
		slog.String(observability.KeyHouseholdID, cred.HouseholdID.String()), slog.String(observability.KeyMemberID, cred.MemberID.String()))
	return SignedIn{Me: me, Token: token}, nil
}

// giveBackUnchecked gives back a try whose password check ended in an error
// (checkErr), so that the password was never compared (Passwords.Verify
// returns an error only before it hashes). It is given back as a try the
// hashing queue refused is: to the pair and the email, and it stays counted
// on the address and the network, so that a flood of requests that time out
// still pauses its own networks. The same statements run for an email with an
// account and for one without. It runs even when the request's context is
// done, within settleTimeout. A failure is logged at Warn, with no email, and
// the try then stays counted. It returns checkErr, the answer of the sign-in.
func (s *AccountService) giveBackUnchecked(ctx context.Context, keys []throttleKeyed, before, after []store.Throttle, now time.Time, checkErr error) error {
	if err := s.settleBounded(ctx, keys, before, after, now); err != nil {
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "sign-in try not given back", observability.Err(err))
	}
	return checkErr
}

// settleBounded gives back a try that never reached the password check, to
// the pair and the email, whether or not the client is still there, within
// settleTimeout.
func (s *AccountService) settleBounded(ctx context.Context, keys []throttleKeyed, before, after []store.Throttle, now time.Time) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), settleTimeout)
	defer cancel()
	return s.settle(ctx, keys, before, after, now, false)
}

// settleRight settles a try whose password was right: the pair starts again
// from zero, and the try is given back to the address and to the email. It
// runs even when the client has gone away, within settleTimeout; a failure is
// logged at Warn (the try then simply stays counted) and fails nothing.
func (s *AccountService) settleRight(ctx context.Context, cred store.Credential, keys []throttleKeyed, before, after []store.Throttle, now time.Time) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), settleTimeout)
	defer cancel()
	if err := s.settle(ctx, keys, before, after, now, true); err != nil {
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "sign-in try not given back",
			slog.String(observability.KeyHouseholdID, cred.HouseholdID.String()), slog.String(observability.KeyMemberID, cred.MemberID.String()),
			observability.Err(err))
	}
}

// holdForSession holds the row of a member who is about to get a session: in
// the exclusive way when devices are remembered, so that the count of their
// devices is exact, the plain one otherwise.
func (s *AccountService) holdForSession(ctx context.Context, memberID uuid.UUID) error {
	if s.Devices == nil {
		return s.Members.Hold(ctx, memberID)
	}
	return s.Members.HoldExclusive(ctx, memberID)
}

// settleTimeout bounds giving back a right password's try, which runs
// whether or not the client is still there.
const settleTimeout = 5 * time.Second

// settle gives back a counted try whose password turned out right (right)
// or was never checked because the hashing queue refused it. For a right
// password the pair starts again from zero and the try is given back to
// every other key; for a refused one it is given back to the pair and the
// email only, and stays counted on the address and the network. before and
// after are each key's throttle before and after the try was counted.
func (s *AccountService) settle(ctx context.Context, keys []throttleKeyed, before, after []store.Throttle, now time.Time, right bool) error {
	return s.IdentityTx.Do(ctx, func(ctx context.Context) error {
		for i, k := range keys {
			if !right && k.name != throttlePair && k.name != throttleEmail {
				continue
			}
			t, err := s.Throttles.Lock(ctx, k.key)
			if errors.Is(err, store.ErrNotFound) {
				// Swept since: nothing to give back.
				continue
			}
			if err != nil {
				return err
			}
			protected := t.Protected
			if right && k.name == throttlePair {
				t = forgetTries(t)
			} else {
				t = giveBack(t, before[i], after[i])
			}
			// Whatever the row went back to, it is protected as it stands.
			t.Protected = protected
			if err := s.Throttles.Save(ctx, t, now); err != nil {
				return err
			}
		}
		return nil
	})
}

// throttleKeyed is one of the keys a sign-in is counted under.
type throttleKeyed struct {
	name string
	key  []byte
	rule throttleRule
}

// errPaused ends a sign-in's counting transaction, rolled back, when a pause
// refuses the try; errCountersFull when the try would need a new row in a
// full counter table in which no room could be made.
var (
	errPaused       = errors.New("sign-in tries paused")
	errCountersFull = errors.New("the sign-in counters are full")
)

// peek looks at the keys' throttles without locking them: how long the first
// paused one, in the keys' order, still refuses tries (zero for none), and
// which keys have no throttle yet.
func (s *AccountService) peek(ctx context.Context, keys []throttleKeyed, now time.Time) (time.Duration, []throttleKeyed, error) {
	raw := make([][]byte, len(keys))
	for i, k := range keys {
		raw[i] = k.key
	}
	found, err := s.Throttles.Peek(ctx, raw)
	if err != nil {
		return 0, nil, err
	}
	byKey := make(map[string]store.Throttle, len(found))
	for _, t := range found {
		byKey[string(t.Key)] = t
	}
	var missing []throttleKeyed
	for _, k := range keys {
		t, ok := byKey[string(k.key)]
		if !ok {
			missing = append(missing, k)
			continue
		}
		if d := pausedFor(t, now); d > 0 {
			return d, missing, nil
		}
	}
	return 0, missing, nil
}

// countRows counts a counter table's rows, by namespace, for the ceiling.
func (s *AccountService) countRows(table string) func(ctx context.Context) (map[string]int64, error) {
	return func(ctx context.Context) (map[string]int64, error) {
		var n map[string]int64
		err := s.IdentityTx.Do(ctx, func(ctx context.Context) error {
			var err error
			if table == tableThrottles {
				var rows int64
				rows, err = s.Throttles.Count(ctx)
				n = map[string]int64{noNamespace: rows}
			} else {
				n, err = s.RateLimits.CountByNamespace(ctx)
			}
			return err
		})
		return n, err
	}
}

// Which bound of the hashing queue refused a request (log only).
const (
	hashingQueue   = "hashing_queue"
	hashingAddress = "hashing_per_address"
)

// hashingRetryAfter is the wait a refusal by the hashing queue announces:
// the queue drains in well under a second.
const hashingRetryAfter = time.Second

// hashingWarnEvery is how often, at most, each bound of the hashing queue
// logs its refusals: a flood is refused thousands of times a minute.
const hashingWarnEvery = time.Minute

// keyRefused is the log key of how many refusals a Warn stands for.
const keyRefused = "refused"

// admit takes a place in the hashing queue for a request from client, or
// refuses it with a *TooManyError of limit. Refusals are logged at Warn, at
// most once per hashingWarnEvery for each bound, with how many there were
// since the last line.
func (s *AccountService) admit(ctx context.Context, limit, client string) (func(), error) {
	release, err := s.Passwords.Admit(client)
	if err == nil {
		return release, nil
	}
	busy := errors.Is(err, ErrHashingClientBusy)
	which := hashingQueue
	if busy {
		which = hashingAddress
	}
	if n := s.hashingWarn.note(which, s.now()); n > 0 {
		log := observability.FromContext(ctx)
		attrs := []slog.Attr{slog.String(keyLimit, which), slog.Int(keyRefused, n)}
		if busy {
			log.LogAttrs(ctx, slog.LevelWarn, "password hashing refused: too many from one address", attrs...)
		} else {
			log.LogAttrs(ctx, slog.LevelWarn, "password hashing refused: queue full", attrs...)
		}
	}
	return nil, &TooManyError{Limit: limit, RetryAfter: hashingRetryAfter}
}

// SignOut ends the session the request was signed in with, on this device
// only. Without one it does nothing.
func (s *AccountService) SignOut(ctx context.Context) error {
	id, ok := auth.From(ctx)
	if !ok || id.SessionKey == nil {
		return nil
	}
	var deleted bool
	// Ending the session is this work: it is not held to the session being on.
	err := s.HouseholdTx.Do(auth.WithoutSessionGuard(ctx), func(ctx context.Context) error {
		var err error
		deleted, err = s.Sessions.End(ctx, id.SessionKey)
		return err
	})
	if err != nil {
		return err
	}
	if deleted {
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "member signed out",
			slog.String(observability.KeyMemberID, id.MemberID.String()))
	}
	// Even when the session was already gone: a connection still open on it
	// ends now rather than at its next check.
	s.publish(ctx, events.ToSession(id.HouseholdID, id.MemberID, id.SessionKey), events.Message{Type: events.TypeSessionEnded})
	// The device stays, signed out: the member's other windows read their devices again.
	if deleted && s.Devices != nil {
		s.publish(ctx, events.ToMember(id.HouseholdID, id.MemberID), events.Message{Type: events.TypeDevicesChanged})
	}
	return nil
}

// publish hands a change to the open screens, when there is a publisher.
func (s *AccountService) publish(ctx context.Context, to events.Audience, msg events.Message) {
	if s.Events != nil {
		s.Events.Publish(ctx, to, msg)
	}
}

// Authenticate is the authenticator: it turns a proof into the member it
// identifies. Only sessions exist for now. A session that is unknown,
// malformed or expired is auth.ErrNotSignedIn (an expired one is deleted).
// renewed reports that the session's end was pushed back, so the carrier
// can refresh what the device keeps. With renew false, the session is only
// checked for validity.
func (s *AccountService) Authenticate(ctx context.Context, proof auth.Proof, renew bool) (auth.Identity, bool, error) {
	if proof.Kind != auth.KindSession {
		return auth.Identity{}, false, auth.ErrNotSignedIn
	}
	tokenHash, ok := sessionTokenHash(proof.Value)
	if !ok {
		return auth.Identity{}, false, auth.ErrNotSignedIn
	}
	return s.identify(ctx, tokenHash, renew)
}

// CheckSession tells whether the session the context's member was
// identified with is still on: nil if it is, auth.ErrNotSignedIn when it was
// signed out, ran out (it is then deleted, as a request would) or no longer
// names that member. It looks the session up exactly as a request does,
// through the identity transactor, but never renews it: a live connection
// that stays open is not a use of the session.
func (s *AccountService) CheckSession(ctx context.Context) error {
	id, ok := auth.From(ctx)
	if !ok || id.SessionKey == nil {
		return auth.ErrNotSignedIn
	}
	found, _, err := s.identify(ctx, id.SessionKey, false)
	if err != nil {
		return err
	}
	if found.MemberID != id.MemberID || found.HouseholdID != id.HouseholdID {
		return auth.ErrNotSignedIn
	}
	return nil
}

// identify finds the member behind a session's token hash, and pushes the
// session's end back when renew is set and it is due. An expired session is
// deleted.
func (s *AccountService) identify(ctx context.Context, tokenHash []byte, renew bool) (auth.Identity, bool, error) {
	now := s.now()
	var (
		session          store.Session
		ends             time.Time
		expired, renewed bool
	)
	err := s.IdentityTx.Do(lookup.WithSession(ctx, tokenHash), func(ctx context.Context) error {
		var err error
		session, err = s.Sessions.Get(ctx, tokenHash)
		if err != nil {
			return err
		}
		// Over by its use or by its age: the lookup holds a session to the
		// absolute end itself, so that one an earlier version wrote past it
		// goes at its next use.
		if sessionOver(session.CreatedAt, session.ExpiresAt, now) {
			expired = true
			_, err := s.Sessions.Delete(ctx, tokenHash)
			return err
		}
		if renew && now.Sub(session.LastUsedAt) >= SessionRenewEvery {
			renewed = true
			ends = sessionEnd(session.CreatedAt, now)
			return s.Sessions.Touch(ctx, tokenHash, now, ends, SessionMaxLife)
		}
		ends = session.ExpiresAt
		return nil
	})
	if errors.Is(err, store.ErrNotFound) || expired {
		return auth.Identity{}, false, auth.ErrNotSignedIn
	}
	if err != nil {
		return auth.Identity{}, false, err
	}
	id := auth.Identity{MemberID: session.MemberID, HouseholdID: session.HouseholdID, SessionKey: tokenHash, SessionRemaining: ends.Sub(now)}
	// Identifying the request is what this transaction is for: the check that
	// holds the rest of the request's work to its session is not made here.
	err = s.HouseholdTx.Do(auth.WithoutSessionGuard(auth.With(ctx, id)), func(ctx context.Context) error {
		m, err := s.Members.Get(ctx, session.MemberID)
		if err != nil {
			return err
		}
		id.Language = m.Language
		id.TimeFormat = m.TimeFormat
		if renewed && s.Devices != nil {
			// The device's last use follows the session's (about once an hour).
			// A session that has none (an older version made it during a
			// rolling deploy) is given one, so that it is listed, removable
			// and counted.
			touched, err := s.Devices.TouchSession(ctx, tokenHash, now)
			if err != nil || touched {
				return err
			}
			deviceID, err := uuid.NewV7()
			if err != nil {
				return err
			}
			_, err = s.Devices.AdoptSession(ctx, tokenHash, deviceID, now)
			return err
		}
		return nil
	})
	if errors.Is(err, store.ErrNotFound) {
		return auth.Identity{}, false, auth.ErrNotSignedIn
	}
	if err != nil {
		return auth.Identity{}, false, err
	}
	return id, renewed, nil
}

// errNotSignedIn is a service call that needs a signed-in member, made
// without one: the request pipeline should have refused it.
var errNotSignedIn = errors.New("no signed-in member in the context")

// Me returns the signed-in member, their email and their household.
func (s *AccountService) Me(ctx context.Context) (Me, error) {
	id, ok := auth.From(ctx)
	if !ok {
		return Me{}, errNotSignedIn
	}
	var me Me
	err := s.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		var err error
		me, err = s.load(ctx, id.MemberID)
		return err
	})
	if errors.Is(err, store.ErrNotFound) {
		// Removed while this request was on its way.
		return Me{}, auth.ErrNotSignedIn
	}
	return me, err
}

// ErrNoPreference is a change of the member's own settings that names none
// of them (the contract requires one).
var ErrNoPreference = errors.New("no setting to change")

// UpdatePreferences saves the signed-in member's own settings: their
// language, which then wins over the request's for everything they read,
// and their time format, how times of day are written for them ("h12" or
// "h24"; once chosen, it stays whatever the language). A setting given as
// "" keeps its value. A language the app is not translated into is saved as
// English; a time format it does not know is ErrInvalidTimeFormat. Every
// open screen of the member is told (me.updated).
func (s *AccountService) UpdatePreferences(ctx context.Context, lang, timeFormat string) (Me, error) {
	id, ok := auth.From(ctx)
	if !ok {
		return Me{}, errNotSignedIn
	}
	if lang == "" && timeFormat == "" {
		return Me{}, ErrNoPreference
	}
	if lang != "" {
		lang = supportedLanguage(lang)
	}
	if timeFormat != "" && !slices.Contains(TimeFormats, timeFormat) {
		return Me{}, ErrInvalidTimeFormat
	}
	now := s.now()
	var me Me
	err := s.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		_, err := s.Members.UpdatePreferences(ctx, id.MemberID, store.MemberPreferences{Language: lang, TimeFormat: timeFormat}, now)
		if err != nil {
			return err
		}
		// Read again, in one statement with the household: the member's
		// version counts a change of the time zone too. The update holds
		// the member's row, so a change of the time zone waits for this
		// transaction, and what is read here is what this save commits.
		me, err = s.load(ctx, id.MemberID)
		return err
	})
	if errors.Is(err, store.ErrNotFound) {
		// Removed while this request was on its way: the update waited for
		// the removal and found no row.
		return Me{}, auth.ErrNotSignedIn
	}
	if err != nil {
		return Me{}, err
	}
	attrs := []slog.Attr{slog.String(observability.KeyMemberID, id.MemberID.String())}
	if lang != "" {
		attrs = append(attrs, slog.String(keyLanguage, lang))
	}
	if timeFormat != "" {
		attrs = append(attrs, slog.String(keyTimeFormat, timeFormat))
	}
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "member preferences changed", attrs...)
	// Every open screen of the member follows, this one included.
	s.publish(ctx, events.ToMember(id.HouseholdID, id.MemberID), events.Message{Type: events.TypeMeUpdated, Payload: me})
	return me, nil
}

// load reads a member, their email and their household, inside a household
// transaction. The member and the household come from one statement: the
// member's version counts what changes in either.
func (s *AccountService) load(ctx context.Context, memberID uuid.UUID) (Me, error) {
	m, h, err := s.Members.GetWithHousehold(ctx, memberID)
	if err != nil {
		return Me{}, err
	}
	c, err := s.Credentials.GetByMember(ctx, memberID)
	if err != nil {
		return Me{}, err
	}
	return Me{Member: m, Email: c.Email, Household: h}, nil
}

// SweepResult is what one sweep deleted.
type SweepResult struct {
	Sessions, Throttles, RateLimits, Confirmations, PasswordResets, Devices int64
}

// legacySweepEvery is how often the counters without an end are swept once
// the process is past its start-up (legacySweepStartup, legacySweepStarts).
const legacySweepEvery = 24 * time.Hour

// While the process is younger than legacySweepStartup or has run fewer than
// legacySweepStarts sweeps, every sweep also sweeps the counters without an
// end, so one made by the previous version leaves within about two sweep
// intervals of the upgrade, as one with an end does.
const (
	legacySweepStartup = 3 * time.Hour
	legacySweepStarts  = 3
)

// sweepBatch is how many stale counters one sweep transaction deletes.
const sweepBatch = 1000

// Sweep deletes expired sessions, household confirmations and password
// reset links, the devices unused for DeviceLifetime, and the counters that no longer count
// anything: a throttle untouched for ForgetAfter and not paused (its next
// wrong try would start from zero anyway), a household-creation window that
// is over. Each kind is deleted in its own transactions, the counters in
// batches that pass over any a sign-in or a creation holds, so the sweep
// never waits for one. Expired sessions are passed over the same way when
// another transaction holds them (a removal, a sign-out, a password reset,
// a renewal), and a later run deletes any that are left. serve runs it on a
// ticker (Sweeper); it logs only the failure of the sweep of counters
// without an end, which it survives.
func (s *AccountService) Sweep(ctx context.Context) (SweepResult, error) {
	now := s.now()
	var r SweepResult
	// Rows are about to go: the ceiling counts again at its next check, and
	// knows when the next sweep is due.
	s.ceiling.swept(now)
	defer s.ceiling.forget()
	err := s.IdentityTx.Do(ctx, func(ctx context.Context) error {
		var err error
		r.Sessions, err = s.Sessions.DeleteExpired(ctx)
		return err
	})
	if err != nil {
		return SweepResult{}, err
	}
	for {
		var n int64
		err := s.IdentityTx.Do(ctx, func(ctx context.Context) error {
			var err error
			n, err = s.Throttles.DeleteStale(ctx, now.Add(-ForgetAfter), now, sweepBatch)
			return err
		})
		if err != nil {
			return SweepResult{}, err
		}
		r.Throttles += n
		if n < sweepBatch {
			break
		}
	}
	// One flow at a time, each in batches of its own, so that a flow with
	// nothing left over is read once and the rows a batch deletes are
	// unlocked by its commit before the next batch runs.
	var namespaces []string
	err = s.IdentityTx.Do(ctx, func(ctx context.Context) error {
		var err error
		namespaces, err = s.RateLimits.EndNamespaces(ctx)
		return err
	})
	if err != nil {
		return SweepResult{}, err
	}
	for _, namespace := range namespaces {
		for {
			var n int64
			err := s.IdentityTx.Do(ctx, func(ctx context.Context) error {
				var err error
				n, err = s.RateLimits.DeleteStale(ctx, namespace, now, sweepBatch)
				return err
			})
			if err != nil {
				return SweepResult{}, err
			}
			r.RateLimits += n
			if n < sweepBatch {
				break
			}
		}
	}
	for s.PendingConfirmations != nil {
		var n int64
		err := s.IdentityTx.Do(ctx, func(ctx context.Context) error {
			var err error
			n, err = s.PendingConfirmations.DeleteExpired(ctx)
			return err
		})
		if err != nil {
			return SweepResult{}, err
		}
		r.Confirmations += n
		if n < sweepBatch {
			break
		}
	}
	for s.PasswordResets != nil {
		var n int64
		err := s.IdentityTx.Do(ctx, func(ctx context.Context) error {
			var err error
			n, err = s.PasswordResets.DeleteExpired(ctx)
			return err
		})
		if err != nil {
			return SweepResult{}, err
		}
		r.PasswordResets += n
		if n < sweepBatch {
			break
		}
	}
	for s.Devices != nil {
		var n int64
		err := s.IdentityTx.Do(ctx, func(ctx context.Context) error {
			var err error
			n, err = s.Devices.DeleteStale(ctx)
			return err
		})
		if err != nil {
			return SweepResult{}, err
		}
		r.Devices += n
		if n < sweepBatch {
			break
		}
	}
	// Counters without an end come from a version before the column. Nothing
	// indexes them, so reading them costs every counter older than the
	// window. It runs last, so that its failure skips no other sweep, and it runs at each sweep while the process starts up, which makes
	// them leave as fast as the others after an upgrade, and then once a day,
	// the longest window, which catches those an older instance makes while
	// an upgrade rolls out.
	first := s.firstSweepAt.Load()
	if first == 0 {
		s.firstSweepAt.CompareAndSwap(0, now.UnixNano())
		first = s.firstSweepAt.Load()
	}
	starting := s.sweeps.Add(1) <= legacySweepStarts || now.Sub(time.Unix(0, first)) < legacySweepStartup
	if last := s.legacySweptAt.Load(); starting || last == 0 || now.Sub(time.Unix(0, last)) >= legacySweepEvery {
		for {
			var n int64
			err := s.IdentityTx.Do(ctx, func(ctx context.Context) error {
				var err error
				n, err = s.RateLimits.DeleteStaleWithoutEnd(ctx, now.Add(-max(s.cfg.CreationWindow, recipientCooldown, confirmationAttemptWindow, inviteMailWindow, agentTokenFailureWindow, passwordResetWindow)), sweepBatch)
				return err
			})
			if err != nil {
				// Last of the sweep and the slowest to read: its failure
				// costs the others nothing, and the next sweep tries again.
				observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "sweep of counters without an end failed", observability.Err(err))
				break
			}
			r.RateLimits += n
			if n < sweepBatch {
				s.legacySweptAt.Store(now.UnixNano())
				break
			}
		}
	}
	return r, nil
}

// Sweeper runs the account service's sweep once at start and then every
// interval, until ctx is cancelled.
type Sweeper struct {
	Accounts *AccountService
	Interval time.Duration
}

// Run sweeps until ctx is cancelled. A sweep that deleted something is
// logged at Info with what it deleted, one that found nothing at Debug, and
// a failed one at Error; the next tick tries again.
func (w Sweeper) Run(ctx context.Context) {
	log := observability.FromContext(ctx)
	log.LogAttrs(ctx, slog.LevelDebug, "sweeper started", observability.Millis(observability.KeyIntervalMS, w.Interval))
	defer log.LogAttrs(ctx, slog.LevelDebug, "sweeper stopped")
	ticker := time.NewTicker(w.Interval)
	defer ticker.Stop()
	for {
		w.sweepOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (w Sweeper) sweepOnce(ctx context.Context) {
	log := observability.FromContext(ctx)
	r, err := w.Accounts.Sweep(ctx)
	switch {
	case ctx.Err() != nil:
		// Stopping: whatever failed, failed because of it.
	case err != nil:
		log.LogAttrs(ctx, slog.LevelError, "sweeping expired sessions and counters failed", observability.Err(err))
	default:
		level := slog.LevelDebug
		if r.Sessions+r.Throttles+r.RateLimits+r.Confirmations+r.PasswordResets+r.Devices > 0 {
			level = slog.LevelInfo
		}
		log.LogAttrs(ctx, level, "expired sessions and counters swept",
			slog.Int64(keySweptSessions, r.Sessions), slog.Int64(keySweptThrottles, r.Throttles), slog.Int64(keySweptRateLimits, r.RateLimits),
			slog.Int64(keySweptConfirmations, r.Confirmations), slog.Int64(keySweptResets, r.PasswordResets), slog.Int64(keySweptDevices, r.Devices))
	}
}

// tzNameRe is the shape of an IANA time zone name.
var tzNameRe = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+){0,2}$`)

// ValidTimeZone reports whether name is an IANA time zone name the server
// can load. "Local" (the server's own zone) is not one.
func ValidTimeZone(name string) bool {
	if len(name) > 64 || name == "Local" || !tzNameRe.MatchString(name) {
		return false
	}
	_, err := time.LoadLocation(name)
	return err == nil
}

// unusableInName: a control character, or a character that reorders the
// text around it (bidirectional controls), which would change how other
// members read what follows the name. Other invisible formatting
// characters, such as the joiner inside an emoji, are allowed.
func unusableInName(r rune) bool {
	switch r {
	case '\u061C', '\u200E', '\u200F', '\u202A', '\u202B', '\u202C', '\u202D', '\u202E',
		'\u2066', '\u2067', '\u2068', '\u2069':
		return true
	}
	return unicode.Is(unicode.Cc, r)
}

// visibleInName reports whether r shows something on its own: not a space,
// not a formatting character (the zero-width ones included), not one of the
// characters Unicode says to ignore when they cannot be shown (such as the
// Hangul fillers and the variation selectors), and not the blank Braille
// pattern, which also shows nothing.
func visibleInName(r rune) bool {
	return !unicode.IsSpace(r) && !unicode.Is(unicode.Cf, r) && !unicode.Is(unicode.Other_Default_Ignorable_Code_Point, r) &&
		!unicode.Is(unicode.Variation_Selector, r) && r != '\u2800'
}

// supportedLanguage is lang if the app is translated into it, else English.
func supportedLanguage(lang string) string {
	for _, l := range Languages {
		if l == lang {
			return l
		}
	}
	return Languages[0]
}

// rateLimitKey is the key a fixed-window counter is stored under.
func rateLimitKey(limit, value string) []byte {
	sum := sha256.Sum256([]byte("homeganizr rate limit\x00" + limit + "\x00" + value))
	return sum[:]
}

// newSessionToken returns a new session's secret value, as the device keeps
// it, and the hash stored for it.
func newSessionToken() (string, []byte, error) {
	raw := make([]byte, sessionTokenBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", nil, fmt.Errorf("session token: %w", err)
	}
	sum := sha256.Sum256(raw)
	return base64.RawURLEncoding.EncodeToString(raw), sum[:], nil
}

// sessionTokenHash returns the stored hash of a session value, or false
// when the value cannot be one.
func sessionTokenHash(token string) ([]byte, bool) {
	raw, ok := decodeSessionToken(token)
	if !ok {
		return nil, false
	}
	sum := sha256.Sum256(raw)
	return sum[:], true
}

func decodeSessionToken(token string) ([]byte, bool) {
	if len(token) != base64.RawURLEncoding.EncodedLen(sessionTokenBytes) {
		return nil, false
	}
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil || len(raw) != sessionTokenBytes {
		return nil, false
	}
	return raw, true
}
