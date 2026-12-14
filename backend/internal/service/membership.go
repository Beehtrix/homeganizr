package service

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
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

// Why a request about who belongs to a household is refused. The handler
// turns each into its answer; none of them is a failure of the server.
var (
	ErrNotOwner             = errors.New("only the household's owner may manage its members and invites")
	ErrMemberNotFound       = errors.New("there is no such member in the household")
	ErrOwnerCannotBeRemoved = errors.New("the household's owner cannot remove themselves")
	ErrMembersBusy          = errors.New("the household's members are being changed by other requests: try again")
	ErrInviteNotFound       = errors.New("there is no such waiting invite in the household")
	ErrAlreadyInvited       = errors.New("the email already has a waiting invite in the household")
	ErrHouseholdFull        = errors.New("the household already holds the most people it can")
	ErrInviteUnavailable    = errors.New("invite emails cannot be accepted for delivery right now")
	ErrInviteLink           = errors.New("the invite link is unusable")
	ErrInviteSignedIn       = errors.New("joining with an invite requires signing out")
)

const (
	// MaxHouseholdPeople is the most people a household holds, members and
	// waiting invites together: one per colour marker.
	MaxHouseholdPeople = 5

	// LimitInvites names the limits on invite emails (TooManyError.Limit).
	LimitInvites = "invites"
	// LimitAcceptInvite names the limits on joining with a link.
	LimitAcceptInvite = "accept_invite"

	// LimitInviteDaily and LimitInviteMailPaused name the two refusals that
	// are not a short wait (TooManyError.Limit): the household's day, and
	// the whole deployment's hour.
	LimitInviteDaily      = "invite_daily"
	LimitInviteMailPaused = "invite_mail_paused"

	limitInviteHousehold   = "invite_household"
	limitInviteDaily       = "invite_household_daily"
	limitInviteDeployment  = "invite_deployment"
	limitInviteRecipient   = "invite_household_recipient"
	limitInviteDelivery    = "invite_recipient"
	limitAcceptInviteToken = "accept_invite_token"

	inviteMailWindow        = time.Hour
	inviteMailDay           = 24 * time.Hour
	inviteDeploymentWindow  = time.Hour
	inviteRecipientCooldown = time.Minute

	// DefaultHouseholdDailyMailLimit and DefaultDeploymentMailLimit are the
	// defaults of invites.household-daily-mail-limit and
	// invites.deployment-mail-limit.
	DefaultHouseholdDailyMailLimit = 30
	DefaultDeploymentMailLimit     = 100
)

// MembershipConfig is what the operator decides about invites.
type MembershipConfig struct {
	// InviteLifetime is how long an invite's link works after it was sent.
	InviteLifetime time.Duration
	// HouseholdMailLimit invite emails one household may send per hour.
	HouseholdMailLimit int
	// HouseholdDailyMailLimit invite emails one household may send in the 24
	// hours that start at its first message.
	HouseholdDailyMailLimit int
	// DeploymentMailLimit invite emails all households together may send in
	// the hour that starts at the first message.
	DeploymentMailLimit int
}

// InviteRedemptionTransactor scopes a join and its claim to one transaction.
type InviteRedemptionTransactor interface {
	DoInviteRedemption(ctx context.Context, fn func(ctx context.Context) error) error
}

// MemberDelivery guards ordinary WebSocket writes while removal commits.
type MemberDelivery interface {
	PauseMemberDelivery(ctx context.Context, householdID, memberID uuid.UUID) (finish func(disconnect bool), err error)
}

const removalConfirmationTimeout = 2 * time.Second

// MembershipService manages who belongs to a household: the owner invites,
// sends again, withdraws and removes; a person joins with the emailed link.
// Invite emails go through the same bounded delivery queue and worker as the
// household confirmation emails.
type MembershipService struct {
	accounts *AccountService
	mail     *Confirmations
	invites  store.InviteRepository
	redeemTx InviteRedemptionTransactor
	delivery MemberDelivery
	// tasks is the household's tasks lock, taken before a member's row when
	// a member is removed (store.TaskRepository's Lock).
	tasks TasksLock
	cfg   MembershipConfig
}

// NewMembershipService returns the service. mail is the delivery queue the
// confirmation emails use.
func NewMembershipService(accounts *AccountService, mail *Confirmations, invites store.InviteRepository, tasks TasksLock, redeemTx InviteRedemptionTransactor, delivery MemberDelivery, cfg MembershipConfig) *MembershipService {
	return &MembershipService{accounts: accounts, mail: mail, invites: invites, tasks: tasks, redeemTx: redeemTx, delivery: delivery, cfg: cfg}
}

// owner returns the signed-in member, inside a household transaction, when
// they own the household; ErrNotOwner otherwise.
func (s *MembershipService) owner(ctx context.Context) (store.Member, error) {
	return requireOwner(ctx, s.accounts.Members)
}

// requireOwner returns the signed-in member, inside a household transaction,
// when they own the household; ErrNotOwner otherwise. Every owner-only
// operation goes through it.
func requireOwner(ctx context.Context, members store.MemberRepository) (store.Member, error) {
	id, ok := auth.From(ctx)
	if !ok {
		return store.Member{}, errNotSignedIn
	}
	m, err := members.Get(ctx, id.MemberID)
	if errors.Is(err, store.ErrNotFound) {
		// Removed while this request was on its way.
		return store.Member{}, ErrNotOwner
	}
	if err != nil {
		return store.Member{}, err
	}
	if !m.Owner {
		return store.Member{}, ErrNotOwner
	}
	return m, nil
}

// inviterEmail is the owner's sign-in address, which the invite email names:
// confirmed by mail, unlike any name, which the owner chose. Inside a
// household transaction.
func (s *MembershipService) inviterEmail(ctx context.Context, owner store.Member) (string, error) {
	c, err := s.accounts.Credentials.GetByMember(ctx, owner.ID)
	if err != nil {
		return "", err
	}
	return c.Email, nil
}

// ListInvites returns the household's waiting invites, the oldest first,
// expired ones included. Owner only.
func (s *MembershipService) ListInvites(ctx context.Context) ([]store.Invite, error) {
	var invites []store.Invite
	err := s.accounts.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		if _, err := s.owner(ctx); err != nil {
			return err
		}
		var err error
		invites, err = s.invites.List(ctx)
		return err
	})
	return invites, err
}

// Invite stores a waiting invite for name and email and hands its email to
// the delivery worker. Owner only, and only with the owner's own password
// (ErrWrongPassword, *TooManyError while the device waits: nothing is stored
// or sent). The answer, and the work done before it,
// are the same whether or not the address has an account anywhere: only
// the worker looks, after the answer, and sends either the link or a short
// note without one.
func (s *MembershipService) Invite(ctx context.Context, name, email, password string) (store.Invite, error) {
	id, ok := auth.From(ctx)
	if !ok {
		return store.Invite{}, errNotSignedIn
	}
	var inviter store.Member
	var from string
	err := s.accounts.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		var err error
		if inviter, err = s.owner(ctx); err != nil {
			return err
		}
		from, err = s.inviterEmail(ctx, inviter)
		return err
	})
	if err != nil {
		return store.Invite{}, err
	}
	name, err = cleanPersonName(name)
	if err != nil {
		return store.Invite{}, err
	}
	email, err = StoredEmail(email)
	if err != nil {
		return store.Invite{}, err
	}
	// The owner's own password, asked again (ConfirmPassword): the invited
	// person becomes a member for good, which a copy of the owner's sign-in
	// alone must not be enough to do. Before any effect of the invite; the
	// last transaction below still holds the whole of it to the session.
	if err := s.accounts.ConfirmPassword(ctx, password); err != nil {
		return store.Invite{}, err
	}
	// The refusals the owner's own list explains come first, so that they
	// cost no invite email from the household's allowance. They are checked
	// again under the household's lock below.
	if err := s.accounts.HouseholdTx.Do(ctx, func(ctx context.Context) error { return s.room(ctx, email) }); err != nil {
		return store.Invite{}, err
	}

	slot, err := s.mail.reserveMail()
	if err != nil {
		return store.Invite{}, ErrInviteUnavailable
	}
	defer slot.release()
	// Counted only once the refusals that need nothing but the request are
	// past; a refusal after this point gives the count back.
	count, err := s.mailLimits(ctx, id.HouseholdID, email)
	if err != nil {
		return store.Invite{}, err
	}
	stored := false
	defer func() {
		if !stored {
			s.giveBack(ctx, count)
		}
	}()
	token, hash, err := newSessionToken()
	if err != nil {
		return store.Invite{}, err
	}
	inviteID, err := uuid.NewV7()
	if err != nil {
		return store.Invite{}, fmt.Errorf("invite id: %w", err)
	}
	now := s.accounts.now()
	var invite store.Invite
	err = s.accounts.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		if err := s.accounts.Members.Lock(ctx); errors.Is(err, store.ErrMembersBusy) {
			return ErrMembersBusy
		} else if err != nil {
			return err
		}
		if err := s.room(ctx, email); err != nil {
			return err
		}
		var err error
		invite, err = s.invites.Create(ctx, store.NewInvite{
			ID: inviteID, TokenHash: hash, Name: name, Email: email, At: now, ExpiresAt: now.Add(s.cfg.InviteLifetime),
		})
		if errors.Is(err, store.ErrAlreadyInvited) {
			return ErrAlreadyInvited
		}
		return err
	})
	if err != nil {
		return store.Invite{}, err
	}
	stored = true
	// A message the deployment-wide cooldown drops still leaves the invite
	// stored; the owner can send it again later.
	s.send(ctx, slot, count.deliver, invite, token, inviter, from)
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "member invited", slog.String(observability.KeyInviteID, invite.ID.String()))
	s.accounts.publish(ctx, events.ToMember(id.HouseholdID, inviter.ID), events.Message{Type: events.TypeInvitesChanged})
	return invite, nil
}

// room refuses an invite the household has no room for (ErrHouseholdFull),
// or one for an address that already has a waiting invite
// (ErrAlreadyInvited). Inside a household transaction. The count is one
// snapshot (InviteRepository.Headcount): outside the members lock, a join
// committing between a count of members and a count of invites would
// otherwise show a full household as having room.
func (s *MembershipService) room(ctx context.Context, email string) error {
	count, err := s.invites.Headcount(ctx, email)
	if err != nil {
		return err
	}
	if count.Invited {
		return ErrAlreadyInvited
	}
	if count.People >= MaxHouseholdPeople {
		return ErrHouseholdFull
	}
	return nil
}

// Resend gives a waiting invite a fresh link, which lasts the invite
// lifetime from now (the previous one stops working), and emails it again
// by the same rule as a new invite. Owner only. A message the
// deployment-wide cooldown drops changes nothing: the link already sent
// keeps working until its end, and the answer is the same.
func (s *MembershipService) Resend(ctx context.Context, inviteID uuid.UUID) (store.Invite, error) {
	id, ok := auth.From(ctx)
	if !ok {
		return store.Invite{}, errNotSignedIn
	}
	var inviter store.Member
	var from string
	var invite store.Invite
	err := s.accounts.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		var err error
		if inviter, err = s.owner(ctx); err != nil {
			return err
		}
		if from, err = s.inviterEmail(ctx, inviter); err != nil {
			return err
		}
		invite, err = s.invites.Get(ctx, inviteID)
		if errors.Is(err, store.ErrNotFound) {
			return ErrInviteNotFound
		}
		return err
	})
	if err != nil {
		return store.Invite{}, err
	}
	slot, err := s.mail.reserveMail()
	if err != nil {
		return store.Invite{}, ErrInviteUnavailable
	}
	defer slot.release()
	count, err := s.mailLimits(ctx, id.HouseholdID, invite.Email)
	if err != nil {
		return store.Invite{}, err
	}
	renewed := false
	defer func() {
		if !renewed {
			s.giveBack(ctx, count)
		}
	}()
	var token string
	var hash []byte
	if count.deliver {
		if token, hash, err = newSessionToken(); err != nil {
			return store.Invite{}, err
		}
	}
	now := s.accounts.now()
	err = s.accounts.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		var err error
		if count.deliver {
			invite, err = s.invites.Renew(ctx, inviteID, hash, now, now.Add(s.cfg.InviteLifetime))
		} else {
			// Never a new link without the email that carries it.
			invite, err = s.invites.Get(ctx, inviteID)
		}
		if errors.Is(err, store.ErrNotFound) {
			return ErrInviteNotFound
		}
		return err
	})
	if err != nil {
		return store.Invite{}, err
	}
	renewed = true
	s.send(ctx, slot, count.deliver, invite, token, inviter, from)
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "invite sent again", slog.String(observability.KeyInviteID, invite.ID.String()))
	s.accounts.publish(ctx, events.ToMember(id.HouseholdID, inviter.ID), events.Message{Type: events.TypeInvitesChanged})
	return invite, nil
}

// Withdraw removes a waiting invite at once; its link stops working. Owner
// only.
func (s *MembershipService) Withdraw(ctx context.Context, inviteID uuid.UUID) error {
	id, ok := auth.From(ctx)
	if !ok {
		return errNotSignedIn
	}
	var owner store.Member
	err := s.accounts.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		var err error
		if owner, err = s.owner(ctx); err != nil {
			return err
		}
		err = s.invites.Delete(ctx, inviteID, owner.ID, s.accounts.now())
		if errors.Is(err, store.ErrNotFound) {
			return ErrInviteNotFound
		}
		return err
	})
	if err != nil {
		return err
	}
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "invite withdrawn", slog.String(observability.KeyInviteID, inviteID.String()))
	s.accounts.publish(ctx, events.ToMember(id.HouseholdID, owner.ID), events.Message{Type: events.TypeInvitesChanged})
	return nil
}

// rateLimitHit is one hit counted on a key, in the window that started at
// start.
type rateLimitHit struct {
	key   []byte
	start time.Time
}

// mailCount is what mailLimits counted for one invite email, and whether the
// email may be handed to delivery.
type mailCount struct {
	deliver bool
	hits    []rateLimitHit
}

// errMailRefused rolls back the counts of an email that one of the
// household's limits refuses.
var errMailRefused = errors.New("invite email refused by a limit")

// mailboxKey is the value the two recipient counters are keyed by: the
// stored form of the address (StoredEmail, which every caller has already
// applied) with the tag after the first plus sign of its local part cut off,
// so that kim+home@x and kim+work@x are one mailbox for counting mail, and
// with simple case folding (caseFold), so that "νικος@x" and "νικοσ@x" are
// one too. It serves only those counters: the invite keeps the stored form
// whole, and "Already invited" compares it whole. A local part that is empty
// once cut (+tag@x) keeps its tag.
func mailboxKey(email string) string {
	email = caseFold(email)
	local, domain, ok := strings.Cut(email, "@")
	if !ok {
		return email
	}
	base, _, _ := strings.Cut(local, "+")
	if base == "" {
		return email
	}
	return base + "@" + domain
}

// mailLimits counts one invite email against the limits, in this order, the
// same for an invite and for sending again, so that two requests never lock
// the counters' rows in opposite orders:
//
//  1. the household and the mailbox: one a minute;
//  2. the household's hour: at most HouseholdMailLimit;
//  3. the household's day (24 hours from its first message): at most
//     HouseholdDailyMailLimit;
//  4. the whole deployment's hour (from its first message): at most
//     DeploymentMailLimit;
//  5. the mailbox for the deployment: one a minute, which never refuses.
//
// Beyond one of the first four it returns a *TooManyError, nothing is sent
// and nothing stays counted: the transaction rolls back. The first three
// are the household's own counts, keyed by the household, and the fourth
// has one key for the deployment, so a refusal says nothing about any other
// household's mailboxes nor about whether the address has an account, and
// the limits run before anything looks the address up. The fourth is the
// same answer for every household. It is called once every refusal that
// needs only the request is past; a refusal after it gives the count back
// (giveBack).
//
// The fifth count protects the recipient from several households at once.
// It never refuses: past it, or when the counters are at their ceiling,
// no room can be made and no one has mailed the address lately, deliver is
// false and the email is silently not sent, as signup does, so an owner
// learns nothing of another household's invites; they can send again a
// minute later. At the ceiling, room is made for that count by evicting the
// flow's old counters, and only when none can be made is the email not
// delivered. Two mailbox spellings that differ by a plus tag are one
// mailbox for the first and the fifth.
func (s *MembershipService) mailLimits(ctx context.Context, household uuid.UUID, email string) (mailCount, error) {
	a := s.accounts
	now := a.now()
	mailbox := mailboxKey(email)
	// The mailbox's minute first: a retry it refuses then does not reach the
	// household's hour. The first four are the household's own, or the
	// deployment's, whose signed-in owner is asking: protected, so that
	// flooding the flow never erases them while their window runs. The
	// mailbox's count for the deployment is not.
	type refusing struct {
		confirmationLimit
		// limit is what the answer names when this one refuses.
		limit string
	}
	chain := []refusing{
		{confirmationLimit{key: rateLimitKey(limitInviteRecipient, household.String()+"\x00"+mailbox), max: 1, window: inviteRecipientCooldown, protected: true}, LimitInvites},
		{confirmationLimit{key: rateLimitKey(limitInviteHousehold, household.String()), max: s.cfg.HouseholdMailLimit, window: inviteMailWindow, protected: true}, LimitInvites},
		{confirmationLimit{key: rateLimitKey(limitInviteDaily, household.String()), max: s.cfg.HouseholdDailyMailLimit, window: inviteMailDay, protected: true}, LimitInviteDaily},
		{confirmationLimit{key: rateLimitKey(limitInviteDeployment, ""), max: s.cfg.DeploymentMailLimit, window: inviteDeploymentWindow, protected: true}, LimitInviteMailPaused},
	}
	limits := make([]confirmationLimit, 0, len(chain)+1)
	for _, l := range chain {
		limits = append(limits, l.confirmationLimit)
	}
	recipient := confirmationLimit{key: rateLimitKey(limitInviteDelivery, mailbox), max: 1, window: inviteRecipientCooldown}
	full, err := a.roomFor(ctx, LimitInvites, now, append(slices.Clone(limits), recipient))
	if err != nil {
		return mailCount{}, err
	}
	var (
		retry   time.Duration
		refused string
		created int64
		count   mailCount
	)
	err = a.IdentityTx.Do(ctx, func(ctx context.Context) error {
		count, created, retry, refused = mailCount{}, 0, 0, ""
		for _, l := range chain {
			wait, start, err := a.hitLimit(ctx, LimitInvites, l.confirmationLimit, now, full, &created)
			if err != nil {
				return err
			}
			if wait > 0 {
				retry, refused = wait, l.limit
				return errMailRefused
			}
			count.hits = append(count.hits, rateLimitHit{l.key, start})
		}
		wait, start, err := a.hitLimit(ctx, LimitInvites, recipient, now, full, &created)
		var ceiling *TooManyError
		if errors.As(err, &ceiling) {
			// At the counters' ceiling, without a row for the address: not
			// delivered, rather than an answer that would depend on whether
			// another household mailed the address lately.
			return nil
		}
		if err != nil {
			return err
		}
		count.hits = append(count.hits, rateLimitHit{recipient.key, start})
		count.deliver = wait == 0
		return nil
	})
	if errors.Is(err, errMailRefused) {
		if refused == LimitInviteMailPaused {
			a.ceiling.mailPaused(ctx, now, s.cfg.DeploymentMailLimit)
		}
		return mailCount{}, &TooManyError{Limit: refused, RetryAfter: retry}
	}
	if err != nil {
		return mailCount{}, err
	}
	a.ceiling.added(tableRateLimits, LimitInvites, created)
	return count, nil
}

// giveBack takes back what mailLimits counted for a request refused after
// it (the household's lock was busy, the household was full, the address
// was already invited, the invite was gone): every count, the household's
// minute, hour and day, the deployment's hour and the mailbox's minute, is
// as if the request had not come. It runs even when the request has been cancelled; a failure is
// logged, and the request keeps its own answer.
func (s *MembershipService) giveBack(ctx context.Context, count mailCount) {
	if len(count.hits) == 0 {
		return
	}
	ctx = context.WithoutCancel(ctx)
	a := s.accounts
	err := a.IdentityTx.Do(ctx, func(ctx context.Context) error {
		for _, h := range count.hits {
			if err := a.RateLimits.GiveBack(ctx, h.key, h.start); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "invite email count not given back", observability.Err(err))
	}
}

// inviteDelivery is one invite email to send: no password, no name, and the
// owner's sign-in address only to write it into the email.
type inviteDelivery struct {
	email, token, inviter, language, requestID string
	days                                       int
}

// send hands the invite's email to the worker, or gives the reserved place
// back when the deployment-wide cooldown holds it. from is the owner's
// sign-in address.
func (s *MembershipService) send(ctx context.Context, slot *mailSlot, deliver bool, invite store.Invite, token string, inviter store.Member, from string) {
	if !deliver {
		return
	}
	job := inviteDelivery{
		email: invite.Email, token: token, inviter: from, language: inviter.Language,
		requestID: observability.RequestIDFrom(ctx), days: lifetimeDays(s.cfg.InviteLifetime),
	}
	slot.send(func(ctx context.Context) { s.deliver(ctx, job) })
}

// lifetimeDays is the invite lifetime in whole days, rounded up, as the
// email states it.
func lifetimeDays(d time.Duration) int {
	day := 24 * time.Hour
	return max(1, int((d+day-1)/day))
}

// deliver looks up whether the address has an account, after the request
// has been answered, and sends the invite's link, or a short note without a
// link when it has one: an account belongs to one household, so there is
// nothing to do, and such an invite can never be used.
func (s *MembershipService) deliver(ctx context.Context, job inviteDelivery) {
	ctx = observability.WithRequestID(ctx, job.requestID)
	used, err := s.mail.hasAccount(ctx, job.email)
	if err == nil {
		// The SMTP sender applies its configured timeout from this point.
		err = s.mail.sender.Send(ctx, s.message(job, used))
	}
	log := observability.FromContext(ctx)
	switch {
	case errors.Is(err, context.Canceled):
	case err != nil:
		log.LogAttrs(ctx, slog.LevelError, "invite delivery failed", observability.Err(err))
	default:
		log.LogAttrs(ctx, slog.LevelInfo, "invite email sent")
	}
}

// message is the invite email in the inviter's language. It carries no
// text the sender chose: the inviter is named by their sign-in address,
// which was confirmed by mail, and the invited person by no name at all.
// html/template escapes the address in the HTML part.
func (s *MembershipService) message(job inviteDelivery, used bool) mail.Message {
	lang := i18n.Match(job.language)
	data := i18n.Data{"Inviter": job.inviter}
	m := mail.Message{To: job.email, Subject: i18n.Render(lang, i18n.MailInviteSubject, nil)}
	if used {
		m.Text = i18n.Render(lang, i18n.MailInviteExistingAccountBody, data)
		return m
	}
	m.Text = i18n.RenderPlural(lang, i18n.MailInviteBody, job.days, data)
	m.Link = s.mail.origin + "/join#token=" + job.token
	m.LinkText = i18n.Render(lang, i18n.MailInviteLink, nil)
	m.LinkLine = linkLine(lang, i18n.MailInviteLink, m.Link)
	return m
}

// Accept joins the household of the invite whose token is given: in one
// transaction it uses the invite up and creates the member (the invite's
// name, the first free colour, language, not the owner), their credentials
// (the invite's address) and a session. Every unusable link, and a link whose
// address has meanwhile got an account, gets ErrInviteLink. A request
// presenting an active session gets ErrInviteSignedIn and changes nothing.
func (s *MembershipService) Accept(ctx context.Context, token, password, language string, client Client) (SignedIn, error) {
	if _, signedIn := auth.From(ctx); signedIn {
		return SignedIn{}, ErrInviteSignedIn
	}
	a := s.accounts
	limits := networkLimits(LimitAcceptInvite, client, confirmationAddressTries, confirmationNetworkTries, confirmationAttemptWindow)
	if err := a.checkLimits(ctx, LimitAcceptInvite, limits); err != nil {
		return SignedIn{}, err
	}
	proof, ok := decodeSessionToken(token)
	if !ok {
		return SignedIn{}, ErrInviteLink
	}
	digest := sha256.Sum256(proof)
	hash := digest[:]
	var invite store.Invite
	err := a.IdentityTx.Do(lookup.WithInvite(ctx, hash), func(ctx context.Context) error {
		var err error
		invite, err = s.invites.FindByToken(ctx, hash)
		return err
	})
	if errors.Is(err, store.ErrNotFound) {
		return SignedIn{}, ErrInviteLink
	}
	if err != nil {
		return SignedIn{}, err
	}
	if !a.now().Before(invite.ExpiresAt) {
		return SignedIn{}, ErrInviteLink
	}
	// Only a known, live token can add a counter.
	perToken := confirmationLimit{key: rateLimitKey(limitAcceptInviteToken, string(hash)), max: confirmationTokenAttempts, window: confirmationAttemptWindow, protected: true}
	if err := a.checkLimits(ctx, LimitAcceptInvite, []confirmationLimit{perToken}); err != nil {
		return SignedIn{}, err
	}
	if err := checkNewPassword(password); err != nil {
		return SignedIn{}, err
	}
	release, err := a.admit(ctx, LimitAcceptInvite, client.Address)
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
	memberID, err := uuid.NewV7()
	if err != nil {
		return SignedIn{}, fmt.Errorf("member id: %w", err)
	}
	now := a.now()
	var (
		me    Me
		owner uuid.UUID
		grant deviceGrant
	)
	err = s.redeemTx.DoInviteRedemption(tenant.With(ctx, invite.HouseholdID), func(ctx context.Context) error {
		if err := a.Members.Lock(ctx); errors.Is(err, store.ErrMembersBusy) {
			return ErrMembersBusy
		} else if err != nil {
			return err
		}
		if err := s.invites.Claim(ctx, invite.ID, proof); errors.Is(err, store.ErrNotFound) {
			return ErrInviteLink
		} else if err != nil {
			return err
		}
		// The household's row, before the member is inserted: a change of the
		// time zone waits for this join, and its trigger then adds one to the
		// new member's version too (00024). Lock order: the members lock, the
		// invite, the household's row, then the rows this join inserts.
		if err := a.Households.HoldShared(ctx); err != nil {
			return err
		}
		members, err := a.Members.List(ctx)
		if err != nil {
			return err
		}
		colour, ok := freeColour(members)
		if !ok {
			return errNoFreeColour
		}
		for _, m := range members {
			if m.Owner {
				owner = m.ID
			}
		}
		_, err = a.Members.Create(ctx, store.NewMember{
			ID: memberID, Name: invite.Name, Colour: colour, Language: supportedLanguage(language), CreatedAt: now,
		})
		if err != nil {
			return err
		}
		err = a.Credentials.Create(ctx, store.Credential{MemberID: memberID, Email: invite.Email, PasswordHash: passwordHash}, now)
		if errors.Is(err, store.ErrEmailInUse) {
			return ErrInviteLink
		} else if err != nil {
			return err
		}
		if grant, err = a.startSession(ctx, memberID, sessionHash, now, nil); err != nil {
			return err
		}
		// The member and the household in one statement, so the version names
		// the one state that is shown.
		m, h, err := a.Members.GetWithHousehold(ctx, memberID)
		if err != nil {
			return err
		}
		me = Me{Member: m, Email: invite.Email, Household: h}
		return nil
	})
	if err != nil {
		return SignedIn{}, err
	}
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "member joined",
		slog.String(observability.KeyHouseholdID, invite.HouseholdID.String()), slog.String(observability.KeyMemberID, memberID.String()),
		slog.String(observability.KeyInviteID, invite.ID.String()))
	a.publish(ctx, events.ToHousehold(invite.HouseholdID), events.Message{Type: events.TypeMembersChanged})
	a.publish(ctx, events.ToMember(invite.HouseholdID, owner), events.Message{Type: events.TypeInvitesChanged})
	a.sessionStarted(ctx, invite.HouseholdID, memberID, grant)
	return SignedIn{Me: me, Token: sessionToken}, nil
}

// errNoFreeColour: a household with every colour taken was asked to take
// one more member. The ceiling on members and invites together makes it
// impossible.
var errNoFreeColour = errors.New("every colour marker of the household is taken")

// freeColour is the first colour, in MemberColours order, no member has.
func freeColour(members []store.Member) (string, bool) {
	for _, c := range MemberColours {
		if !slices.ContainsFunc(members, func(m store.Member) bool { return m.Colour == c }) {
			return c, true
		}
	}
	return "", false
}

// RemoveMember retires a member and their credentials, ends their sessions
// and tokens, and leaves their tasks to nobody. What they did stays
// recorded, naming nobody. Owner only; the owner cannot remove themselves.
// The locks follow the order of every change to tasks: the household's tasks
// lock, then the rows of the tasks given to the member, then the member's
// row. A write in the member's name that races the removal holds the
// member's row last, after the task's (TaskService.holdActor, and SignIn
// before it creates a session): it waits for the removal, then is refused,
// and writes nothing that names them. Every live connection of the member
// ends.
func (s *MembershipService) RemoveMember(ctx context.Context, memberID uuid.UUID) error {
	id, ok := auth.From(ctx)
	if !ok {
		return errNotSignedIn
	}
	var finish func(disconnect bool)
	disconnect := false
	defer func() {
		if finish != nil {
			finish(disconnect)
		}
	}()
	err := s.accounts.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		owner, err := s.owner(ctx)
		if err != nil {
			return err
		}
		if memberID == owner.ID {
			return ErrOwnerCannotBeRemoved
		}
		if err := s.tasks.Lock(ctx); errors.Is(err, store.ErrTasksBusy) {
			return ErrTasksBusy
		} else if err != nil {
			return err
		}
		err = s.accounts.Members.Delete(ctx, memberID, owner.ID, s.accounts.now())
		if errors.Is(err, store.ErrNotFound) {
			return ErrMemberNotFound
		}
		if err != nil {
			return err
		}
		// DB changes remain invisible while we drain ordinary writes.
		// Keep the gate through transaction completion and terminal publish.
		finish, err = s.delivery.PauseMemberDelivery(ctx, id.HouseholdID, memberID)
		return err
	})
	if finish != nil && errors.Is(err, store.ErrCommitOutcomeUnknown) {
		removed, checkErr := s.confirmMemberRemoval(ctx, memberID)
		if checkErr != nil {
			disconnect = true
			observability.FromContext(ctx).LogAttrs(ctx, slog.LevelError, "member removal could not be confirmed",
				slog.String(observability.KeyMemberID, memberID.String()), observability.Err(checkErr))
		}
		if removed {
			err = nil
		}
	}
	if err != nil {
		return err
	}
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "member removed", slog.String(observability.KeyMemberID, memberID.String()))
	// Their sessions are gone: every window of theirs drops to sign-in now
	// rather than at its next check.
	s.accounts.publish(ctx, events.ToMember(id.HouseholdID, memberID), events.Message{Type: events.TypeSessionEnded})
	s.accounts.publish(ctx, events.ToHousehold(id.HouseholdID), events.Message{Type: events.TypeMembersChanged})
	s.accounts.publish(ctx, events.ToHousehold(id.HouseholdID), events.Message{Type: events.TypeTasksChanged})
	return nil
}

func (s *MembershipService) confirmMemberRemoval(ctx context.Context, memberID uuid.UUID) (bool, error) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), removalConfirmationTimeout)
	defer cancel()
	var removed bool
	err := s.accounts.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		// The original transaction held this lock through completion. The
		// subsequent READ COMMITTED statement sees the settled member row.
		if err := s.tasks.Lock(ctx); err != nil {
			return err
		}
		_, err := s.accounts.Members.Get(ctx, memberID)
		if errors.Is(err, store.ErrNotFound) {
			removed = true
			return nil
		}
		return err
	})
	return err == nil && removed, err
}
