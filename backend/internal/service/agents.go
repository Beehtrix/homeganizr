package service

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/events"
	"github.com/homeganizr/homeganizr/backend/internal/lookup"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
	"github.com/homeganizr/homeganizr/backend/internal/store"
	"github.com/homeganizr/homeganizr/backend/internal/toolcatalog"
)

// Agent access (docs/product.md, "Agent access"): a member lets an agent use
// the household through MCP, as themselves, with a personal access token;
// the household's owner sets limits that every token works within.

// Why a request about agent access is refused. The handler turns each into
// its answer; none of them is a failure of the server.
var (
	ErrUnknownTool        = errors.New("a tool name is not in the catalogue")
	ErrToolNeedsReadWrite = errors.New("a tool that changes something was asked for on a read-only token")
	ErrToolSwitchedOff    = errors.New("a tool the household has switched off was asked for")
	ErrTooManyTokens      = errors.New("the member already holds the most active tokens they can")
	ErrTooManyNewTokens   = errors.New("the member created the most tokens they can in 30 days")
	ErrConflictingSwitch  = errors.New("a tool is named both to switch off and to switch on")
	ErrNoTools            = errors.New("a token was asked for with an empty list of tools")
	ErrTokenNameBlank     = errors.New("the token name is empty once trimmed, or shows no visible character")
	ErrTokenNameTooLong   = errors.New("the token name is longer than 60 characters")
	ErrTokenNameUnusable  = errors.New("the token name holds control, separator or invisible formatting characters")
	ErrAgentTokenNotFound = errors.New("the member has no such token")
	ErrInvalidAccess      = errors.New("the access is neither read nor read_write")
	ErrInvalidLifetime    = errors.New("the lifetime is not one of the lifetimes offered")
)

const (
	// MaxActiveAgentTokens is the most tokens a member holds that work (not
	// revoked, not expired).
	MaxActiveAgentTokens = 10
	// DefaultAgentTokenLifetimeDays is a token's lifetime when the member
	// chooses none.
	DefaultAgentTokenLifetimeDays = 90
	// AgentTokenUseEvery is how often, at most, a token's last use is
	// written: a write per call would be a write per tool call.
	AgentTokenUseEvery = time.Hour
	// agentTokenListedFor is how long a revoked or expired token stays in
	// its member's list after it stopped working.
	agentTokenListedFor = 30 * 24 * time.Hour
	// MaxListedAgentTokens is the most tokens a member's list shows.
	MaxListedAgentTokens = 100
	// AgentTokenCreationWindow is the window the tokens a member creates are
	// counted in (AgentConfig.CreationLimit), and
	// DefaultAgentTokenCreationLimit how many by default.
	AgentTokenCreationWindow       = 30 * 24 * time.Hour
	DefaultAgentTokenCreationLimit = 50
	// maxAgentTokenNameChars is the longest token name, in characters.
	maxAgentTokenNameChars = 60

	// AgentTokenPrefix starts every token, so that secret scanners can
	// recognise one.
	AgentTokenPrefix = "hgz_"
	agentTokenBytes  = 32

	// LimitAgentTokens names the limit on failed token uses per network
	// (TooManyError.Limit); LimitAgentWrites the limit on a member's changes
	// to agent access (tokens and the household's limits).
	LimitAgentTokens = "agent_tokens"
	LimitAgentWrites = "agent_writes"

	// limitAgentTokenFailures is the counters' key namespace.
	limitAgentTokenFailures = "agent_token_failures"
	// agentTokenFailureWindow is the window failed token uses are counted
	// in; a counter is swept once it is over.
	agentTokenFailureWindow = time.Hour

	// DefaultAgentTokenFailureLimit failed token uses from one network
	// address (an IPv6 /64) per hour pause that address's token uses until
	// the hour is over; DefaultAgentTokenFailureNetworkLimit from one IPv6
	// /48.
	DefaultAgentTokenFailureLimit        = 20
	DefaultAgentTokenFailureNetworkLimit = 200

	// agentWarnEvery is how often, at most, failed token uses are logged:
	// a flood of wrong tokens is refused many times a minute.
	agentWarnEvery = time.Minute
)

// AgentTokenLifetimes are the lifetimes a member may choose, in days.
var AgentTokenLifetimes = []int{30, 90, 365}

// The reasons a tool is refused to an agent (AgentPolicy), each also a tool
// result's error code. A refused tool is also left out of the tool list.
const (
	// RefusalNotSignedIn: the call carries no access token.
	RefusalNotSignedIn = "not_signed_in"
	// RefusalAgentAccessOff: the household has switched agent access off.
	RefusalAgentAccessOff = "agent_access_off"
	// RefusalToolDisabled: the household has switched this tool off.
	RefusalToolDisabled = "tool_disabled"
	// RefusalToolNotOnToken: the token was not given this tool (a read-only
	// token is never given one that changes something).
	RefusalToolNotOnToken = "tool_not_on_token"
)

// AgentConfig is what the operator decides about agent access.
type AgentConfig struct {
	// FailureLimit failed token uses from one network address (an IPv6 /64)
	// within an hour, and FailureNetworkLimit from one IPv6 /48, pause the
	// token uses of that address or network until the hour is over.
	FailureLimit        int
	FailureNetworkLimit int
	// CreationLimit is how many tokens a member may create within
	// AgentTokenCreationWindow, revoked ones included, so that a member's
	// history stays bounded without deleting anything. Zero or less means
	// DefaultAgentTokenCreationLimit.
	CreationLimit int
}

// AgentService manages agent access: the household's limits, the member's
// tokens, and who a token presented to the agent endpoint belongs to.
type AgentService struct {
	accounts *AccountService
	tokens   store.AgentTokenRepository
	// limiter limits a member's changes to agent access. Nil limits nothing.
	limiter *MemberLimiter
	cfg     AgentConfig
	// warn keeps the Warns about failed token uses to a few lines.
	warn *warnLimiter
}

// NewAgentService returns the service. It uses the account service's
// repositories, transactors, clock, events and counter ceiling.
func NewAgentService(accounts *AccountService, tokens store.AgentTokenRepository, limiter *MemberLimiter, cfg AgentConfig) *AgentService {
	if cfg.CreationLimit <= 0 {
		cfg.CreationLimit = DefaultAgentTokenCreationLimit
	}
	return &AgentService{accounts: accounts, tokens: tokens, limiter: limiter, cfg: cfg, warn: newWarnLimiter(agentWarnEvery)}
}

// allow takes one change from the member's bucket.
func (s *AgentService) allow(member uuid.UUID) error {
	if s.limiter == nil {
		return nil
	}
	if ok, retry := s.limiter.Allow(member); !ok {
		return &TooManyError{Limit: LimitAgentWrites, RetryAfter: retry}
	}
	return nil
}

// Settings returns the household's limits on agents. Any member may read
// them. Disabled tools are listed in the catalogue's order; a name the
// catalogue no longer knows is left out.
func (s *AgentService) Settings(ctx context.Context) (store.AgentSettings, error) {
	if _, ok := auth.From(ctx); !ok {
		return store.AgentSettings{}, errNotSignedIn
	}
	st, err := s.readSettings(ctx)
	if err != nil {
		return store.AgentSettings{}, err
	}
	st.DisabledTools = toolcatalog.Order(st.DisabledTools)
	return st, nil
}

// readSettings reads the context's household's limits.
func (s *AgentService) readSettings(ctx context.Context) (store.AgentSettings, error) {
	var st store.AgentSettings
	err := s.accounts.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		var err error
		st, err = s.accounts.Households.GetAgentSettings(ctx)
		return err
	})
	return st, err
}

// UpdateSettings changes the household's limits: agent access as a whole,
// and the tools in change.SwitchOff and change.SwitchOn switched off and
// back on; every other tool keeps its state, so two owners changing
// different tools at once never undo each other. Owner only (ErrNotOwner).
// A tool name the catalogue does not know is ErrUnknownTool, a name in both
// lists ErrConflictingSwitch. It returns the limits as they now are. When
// something changed, every open screen of the household is told
// (agent_settings.changed); a change that changes nothing is neither logged
// nor told.
func (s *AgentService) UpdateSettings(ctx context.Context, change store.AgentSettingsChange) (store.AgentSettings, error) {
	id, ok := auth.From(ctx)
	if !ok {
		return store.AgentSettings{}, errNotSignedIn
	}
	if err := s.allow(id.MemberID); err != nil {
		return store.AgentSettings{}, err
	}
	for _, name := range slices.Concat(change.SwitchOff, change.SwitchOn) {
		if _, known := toolcatalog.Lookup(name); !known {
			return store.AgentSettings{}, ErrUnknownTool
		}
	}
	for _, name := range change.SwitchOff {
		if slices.Contains(change.SwitchOn, name) {
			return store.AgentSettings{}, ErrConflictingSwitch
		}
	}
	var st store.AgentSettings
	var changed bool
	err := s.accounts.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		m, err := s.accounts.Members.Get(ctx, id.MemberID)
		if errors.Is(err, store.ErrNotFound) {
			return auth.ErrNotSignedIn
		}
		if err != nil {
			return err
		}
		if !m.Owner {
			return ErrNotOwner
		}
		st, changed, err = s.accounts.Households.UpdateAgentSettings(ctx, change)
		return err
	})
	if err != nil {
		return store.AgentSettings{}, err
	}
	st.DisabledTools = toolcatalog.Order(st.DisabledTools)
	if !changed {
		return st, nil
	}
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "agent access limits changed",
		slog.String(observability.KeyMemberID, id.MemberID.String()),
		slog.Bool(keyAgentAccessEnabled, st.Enabled), slog.Int(keyDisabledTools, len(st.DisabledTools)))
	s.accounts.publish(ctx, events.ToHousehold(id.HouseholdID), events.Message{Type: events.TypeAgentSettingsChanged})
	return st, nil
}

// Log keys of the agent access lines.
const (
	keyAgentAccessEnabled = "agent_access_enabled"
	keyDisabledTools      = "disabled_tools"
	keyTools              = "tools"
	keyAccess             = "access"
)

// AgentTokenState is whether a token works (the contract's AgentTokenState).
type AgentTokenState string

const (
	AgentTokenActive  AgentTokenState = "active"
	AgentTokenExpired AgentTokenState = "expired"
	AgentTokenRevoked AgentTokenState = "revoked"
)

// AgentTokenView is one of the member's tokens as their list shows it.
type AgentTokenView struct {
	store.AgentToken
	State AgentTokenState
}

// view is t as its member sees it at now: its state, and its tools in the
// catalogue's order (a tool the catalogue no longer knows is left out).
func view(t store.AgentToken, now time.Time) AgentTokenView {
	state := AgentTokenActive
	switch {
	case t.RevokedAt != nil:
		state = AgentTokenRevoked
	case !now.Before(t.ExpiresAt):
		state = AgentTokenExpired
	}
	t.Tools = toolcatalog.Order(t.Tools)
	return AgentTokenView{AgentToken: t, State: state}
}

// NewAgentToken is what creating a token takes.
type NewAgentToken struct {
	Name string
	// Access is store.AgentAccessRead or store.AgentAccessReadWrite.
	Access string
	// Tools are the tools to give it; nil for every tool the access permits
	// that the household allows now.
	Tools []string
	// LifetimeDays is one of AgentTokenLifetimes, or 0 for
	// DefaultAgentTokenLifetimeDays.
	LifetimeDays int
	// Password is the member's own current password, asked again because a
	// token outlasts the session (AccountService.ConfirmPassword). Never
	// stored or logged.
	Password string
}

// CreatedAgentToken is a new token and its secret, shown this once.
type CreatedAgentToken struct {
	Token  AgentTokenView
	Secret string
}

// CreateToken creates a token for the signed-in member. Refusals: the name's
// (ErrTokenNameBlank, ErrTokenNameTooLong, ErrTokenNameUnusable), the
// tools' (ErrUnknownTool, ErrToolNeedsReadWrite, ErrToolSwitchedOff, checked
// in that order; an empty list is ErrNoTools), ErrWrongPassword for a password
// that is not the member's (nothing is created; the member stays signed in)
// and *TooManyError while the device waits after too many wrong ones
// (ConfirmPassword), ErrTooManyTokens when the
// member holds MaxActiveAgentTokens that work, and ErrTooManyNewTokens when
// they created AgentConfig.CreationLimit tokens within
// AgentTokenCreationWindow. Every open screen of the member is told
// (agent_tokens.changed).
func (s *AgentService) CreateToken(ctx context.Context, in NewAgentToken) (CreatedAgentToken, error) {
	id, ok := auth.From(ctx)
	if !ok {
		return CreatedAgentToken{}, errNotSignedIn
	}
	if err := s.allow(id.MemberID); err != nil {
		return CreatedAgentToken{}, err
	}
	name, err := cleanTokenName(in.Name)
	if err != nil {
		return CreatedAgentToken{}, err
	}
	if in.Access != store.AgentAccessRead && in.Access != store.AgentAccessReadWrite {
		return CreatedAgentToken{}, ErrInvalidAccess
	}
	days := in.LifetimeDays
	if days == 0 {
		days = DefaultAgentTokenLifetimeDays
	}
	if !slices.Contains(AgentTokenLifetimes, days) {
		return CreatedAgentToken{}, ErrInvalidLifetime
	}
	readWrite := in.Access == store.AgentAccessReadWrite
	if in.Tools != nil {
		if len(in.Tools) == 0 {
			return CreatedAgentToken{}, ErrNoTools
		}
		if err := checkTokenTools(in.Tools, readWrite); err != nil {
			return CreatedAgentToken{}, err
		}
	}
	// The password is checked before anything is made, and outside the
	// transaction below, whose last statement still holds the whole creation
	// to the session being on.
	if err := s.accounts.ConfirmPassword(ctx, in.Password); err != nil {
		return CreatedAgentToken{}, err
	}
	secret, hash, err := newAgentToken()
	if err != nil {
		return CreatedAgentToken{}, err
	}
	tokenID, err := uuid.NewV7()
	if err != nil {
		return CreatedAgentToken{}, fmt.Errorf("token id: %w", err)
	}
	now := s.accounts.now()
	token := store.NewAgentToken{
		ID: tokenID, MemberID: id.MemberID, TokenHash: hash, Name: name, Access: in.Access,
		CreatedAt: now, ExpiresAt: now.Add(time.Duration(days) * 24 * time.Hour),
	}
	err = s.accounts.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		st, err := s.accounts.Households.GetAgentSettings(ctx)
		if err != nil {
			return err
		}
		token.Tools, err = grantedTools(in.Tools, readWrite, st.DisabledTools)
		if err != nil {
			return err
		}
		// The member's row first: two creations take turns, and a removal
		// under way is waited for and then seen.
		if err := s.tokens.LockOwner(ctx, id.MemberID); errors.Is(err, store.ErrNotFound) {
			return auth.ErrNotSignedIn
		} else if err != nil {
			return err
		}
		n, err := s.tokens.CountActive(ctx, id.MemberID, now)
		if err != nil {
			return err
		}
		if n >= MaxActiveAgentTokens {
			return ErrTooManyTokens
		}
		n, err = s.tokens.CountCreatedSince(ctx, id.MemberID, now.Add(-AgentTokenCreationWindow))
		if err != nil {
			return err
		}
		if n >= s.cfg.CreationLimit {
			return ErrTooManyNewTokens
		}
		return s.tokens.Create(ctx, token)
	})
	if err != nil {
		return CreatedAgentToken{}, err
	}
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "agent token created",
		slog.String(observability.KeyMemberID, id.MemberID.String()),
		slog.String(observability.KeyTokenID, tokenID.String()), slog.String(keyAccess, in.Access), slog.Int(keyTools, len(token.Tools)))
	s.accounts.publish(ctx, events.ToMember(id.HouseholdID, id.MemberID), events.Message{Type: events.TypeAgentTokensChanged})
	return CreatedAgentToken{
		Token: view(store.AgentToken{
			ID: token.ID, MemberID: token.MemberID, Name: token.Name, Access: token.Access, Tools: token.Tools,
			CreatedAt: token.CreatedAt, ExpiresAt: token.ExpiresAt,
		}, now),
		Secret: secret,
	}, nil
}

// checkTokenTools checks the tools asked for a token, before anything is
// read: every name is in the catalogue (ErrUnknownTool), and a read-only
// token asks for no tool that changes something (ErrToolNeedsReadWrite).
func checkTokenTools(tools []string, readWrite bool) error {
	for _, name := range tools {
		if _, known := toolcatalog.Lookup(name); !known {
			return ErrUnknownTool
		}
	}
	for _, name := range tools {
		if t, _ := toolcatalog.Lookup(name); !readWrite && !t.ReadOnly {
			return ErrToolNeedsReadWrite
		}
	}
	return nil
}

// grantedTools are the tools a new token is given, in the catalogue's order:
// those asked for, none of which the household may have switched off
// (ErrToolSwitchedOff), or with none asked for, every tool the access
// permits that the household allows. A token is given at least one tool:
// with none left, ErrToolSwitchedOff.
func grantedTools(asked []string, readWrite bool, disabled []string) ([]string, error) {
	if asked != nil {
		for _, name := range asked {
			if slices.Contains(disabled, name) {
				return nil, ErrToolSwitchedOff
			}
		}
		return toolcatalog.Order(asked), nil
	}
	var tools []string
	for _, t := range toolcatalog.All() {
		if (readWrite || t.ReadOnly) && !slices.Contains(disabled, t.Name) {
			tools = append(tools, t.Name)
		}
	}
	if len(tools) == 0 {
		return nil, ErrToolSwitchedOff
	}
	return tools, nil
}

// cleanTokenName is a token's name as it is stored, cleaned like a room
// name (cleanLine), 1 to 60 characters.
func cleanTokenName(name string) (string, error) {
	name, problem := cleanLine(name, maxAgentTokenNameChars)
	switch problem {
	case lineBlank:
		return "", ErrTokenNameBlank
	case lineTooLong:
		return "", ErrTokenNameTooLong
	case lineUnusable:
		return "", ErrTokenNameUnusable
	}
	return name, nil
}

// ListTokens returns the signed-in member's own tokens: those that work, the
// newest first, then those revoked or expired less than 30 days ago, the
// most recently ended first; at most MaxListedAgentTokens.
func (s *AgentService) ListTokens(ctx context.Context) ([]AgentTokenView, error) {
	id, ok := auth.From(ctx)
	if !ok {
		return nil, errNotSignedIn
	}
	now := s.accounts.now()
	var tokens []store.AgentToken
	err := s.accounts.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		var err error
		tokens, err = s.tokens.List(ctx, id.MemberID, now, now.Add(-agentTokenListedFor), MaxListedAgentTokens)
		return err
	})
	if err != nil {
		return nil, err
	}
	out := make([]AgentTokenView, 0, len(tokens))
	for _, t := range tokens {
		out = append(out, view(t, now))
	}
	return out, nil
}

// RevokeToken revokes one of the signed-in member's tokens: it stops working
// at once. A token of another member, or none, is ErrAgentTokenNotFound; a
// token already revoked or expired is left as it is. Every open screen of
// the member is told (agent_tokens.changed) when it was revoked now.
func (s *AgentService) RevokeToken(ctx context.Context, tokenID uuid.UUID) error {
	id, ok := auth.From(ctx)
	if !ok {
		return errNotSignedIn
	}
	if err := s.allow(id.MemberID); err != nil {
		return err
	}
	now := s.accounts.now()
	revoked := false
	err := s.accounts.HouseholdTx.Do(ctx, func(ctx context.Context) error {
		// The member's row first, as every write naming the acting member
		// (docs/tenancy.md): otherwise the revocation's reference to them
		// would lock it after the token's row, the other way round from a
		// removal, which locks the member and then deletes their tokens.
		if err := s.accounts.Members.Hold(ctx, id.MemberID); errors.Is(err, store.ErrNotFound) {
			return auth.ErrNotSignedIn
		} else if err != nil {
			return err
		}
		t, err := s.tokens.Get(ctx, id.MemberID, tokenID)
		if errors.Is(err, store.ErrNotFound) {
			return ErrAgentTokenNotFound
		}
		if err != nil {
			return err
		}
		if t.RevokedAt != nil || !now.Before(t.ExpiresAt) {
			return nil
		}
		revoked, err = s.tokens.Revoke(ctx, id.MemberID, tokenID, now)
		return err
	})
	if err != nil || !revoked {
		return err
	}
	observability.FromContext(ctx).LogAttrs(ctx, slog.LevelInfo, "agent token revoked",
		slog.String(observability.KeyMemberID, id.MemberID.String()),
		slog.String(observability.KeyTokenID, tokenID.String()))
	s.accounts.publish(ctx, events.ToMember(id.HouseholdID, id.MemberID), events.Message{Type: events.TypeAgentTokensChanged})
	return nil
}

// AuthenticateToken identifies the member behind a token presented to the
// agent endpoint from a network address (clientaddr.Key) and its wider
// network (clientaddr.NetworkKey, "" for none). A token that works is always
// accepted, whatever the address has done. A token that is unknown,
// malformed, expired or revoked, or whose member is gone, is a failed use,
// counted per address and per network: up to the limit it is
// auth.ErrNotSignedIn, whichever case it was; past the limit, on the address
// or the network, it is a *TooManyError saying how long until the hour is
// over. Each counter is one atomic upsert, so uses at the same moment are
// counted exactly, and every failure past the limit gets the wait.
func (s *AgentService) AuthenticateToken(ctx context.Context, token, address, network string) (auth.Identity, error) {
	if hash, ok := agentTokenHash(token); ok {
		id, err := s.identify(ctx, hash, true)
		if !errors.Is(err, auth.ErrNotSignedIn) {
			return id, err
		}
	}
	now := s.accounts.now()
	limits := networkLimits(limitAgentTokenFailures, Client{Address: address, Network: network},
		s.cfg.FailureLimit, s.cfg.FailureNetworkLimit, agentTokenFailureWindow)
	wait, err := s.countFailure(ctx, limits, now)
	if err != nil {
		return auth.Identity{}, err
	}
	// A failed use, logged a few times a minute at most. The line never
	// carries the token, nor which case it was.
	if wait > 0 {
		if n := s.warn.note("paused", now); n > 0 {
			observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "agent token uses paused",
				slog.String(keyLimit, LimitAgentTokens), slog.Int(keyRefused, n), observability.Millis(observability.KeyRetryInMS, wait))
		}
		return auth.Identity{}, &TooManyError{Limit: LimitAgentTokens, RetryAfter: wait}
	}
	if n := s.warn.note("refused", now); n > 0 {
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "agent token refused",
			slog.String(keyLimit, LimitAgentTokens), slog.Int(keyRefused, n))
	}
	return auth.Identity{}, auth.ErrNotSignedIn
}

// countFailure counts one failed use on the network and the address, in one
// transaction, widest first (the order of limits, as networkLimits gives it),
// and stops at the first limit already exceeded. It returns how long the use
// must wait: zero while all are within their limits, otherwise until the end
// of that limit's window. When the network and the address are both over, the
// wait is the network's, the first one found over, not the later of the two.
// An address inside a network over its limit is not counted, so it gets no
// row of its own. When failed agent tokens hold the ceiling of rows of the
// counter table (see counterCeiling) and a counter needs a new row, room is
// made by evicting the flow's old rows; only when none can be made is the
// use refused with the wait answer (*TooManyError). Other flows' rows do not
// count against that ceiling and are never evicted for it. Rows the transaction created count
// towards the ceiling only once it committed.
func (s *AgentService) countFailure(ctx context.Context, limits []confirmationLimit, now time.Time) (time.Duration, error) {
	a := s.accounts
	full, err := a.roomFor(ctx, LimitAgentTokens, now, limits)
	if err != nil {
		return 0, err
	}
	var wait time.Duration
	var created int64
	err = a.IdentityTx.Do(ctx, func(ctx context.Context) error {
		wait, created = 0, 0 // a retried transaction counts afresh
		for _, l := range limits {
			// The widest block first, and no further once one is over: a
			// paused network adds no counter row for each new address in it.
			w, _, err := a.hitLimit(ctx, LimitAgentTokens, l, now, full, &created)
			if err != nil {
				return err
			}
			if w > 0 {
				wait = w
				break
			}
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	a.ceiling.added(tableRateLimits, LimitAgentTokens, created)
	return wait, nil
}

// Authenticate is the authenticator for a token the pipeline's carrier read
// (api.AgentTokenCarrier): the token the agent endpoint already accepted,
// looked up again for the operation, so that a token revoked meanwhile, or
// a member removed, stops it there too. It counts no failure: the endpoint
// did. Renewal is only the record of the token's last use.
func (s *AgentService) Authenticate(ctx context.Context, proof auth.Proof, renew bool) (auth.Identity, bool, error) {
	if proof.Kind != auth.KindAgentToken {
		return auth.Identity{}, false, auth.ErrNotSignedIn
	}
	hash, ok := agentTokenHash(proof.Value)
	if !ok {
		return auth.Identity{}, false, auth.ErrNotSignedIn
	}
	id, err := s.identify(ctx, hash, renew)
	return id, false, err
}

// identify finds the member behind a token's hash, and what the token
// gives. A token that is unknown, revoked or expired, or whose member is
// gone, is auth.ErrNotSignedIn. With renew, the token's last use is recorded
// when the one on record is AgentTokenUseEvery old or more.
func (s *AgentService) identify(ctx context.Context, tokenHash []byte, renew bool) (auth.Identity, error) {
	a := s.accounts
	now := a.now()
	var g store.AgentTokenGrant
	err := a.IdentityTx.Do(lookup.WithAgentToken(ctx, tokenHash), func(ctx context.Context) error {
		var err error
		g, err = s.tokens.GetByHash(ctx, tokenHash)
		return err
	})
	if errors.Is(err, store.ErrNotFound) {
		return auth.Identity{}, auth.ErrNotSignedIn
	}
	if err != nil {
		return auth.Identity{}, err
	}
	if g.RevokedAt != nil || !now.Before(g.ExpiresAt) {
		return auth.Identity{}, auth.ErrNotSignedIn
	}
	id := auth.Identity{
		MemberID: g.MemberID, HouseholdID: g.HouseholdID,
		// Any access but read and write is read-only: an unknown value never
		// opens the tools that change something.
		Agent: &auth.AgentGrant{TokenID: g.ID, ReadOnly: g.Access != store.AgentAccessReadWrite, Tools: slices.Clone(g.Tools)},
	}
	err = a.HouseholdTx.Do(auth.With(ctx, id), func(ctx context.Context) error {
		touch := renew && (g.LastUsedAt == nil || now.Sub(*g.LastUsedAt) >= AgentTokenUseEvery)
		if touch {
			if err := a.Members.Hold(ctx, g.MemberID); err != nil {
				return err
			}
		}
		m, err := a.Members.Get(ctx, g.MemberID)
		if err != nil {
			return err
		}
		id.Language, id.TimeFormat = m.Language, m.TimeFormat
		if touch {
			return s.tokens.Touch(ctx, g.ID, now, now.Add(-AgentTokenUseEvery))
		}
		return nil
	})
	if errors.Is(err, store.ErrNotFound) {
		return auth.Identity{}, auth.ErrNotSignedIn
	}
	if err != nil {
		return auth.Identity{}, err
	}
	return id, nil
}

// newAgentToken returns a new token's secret, as the member gives it to
// their agent, and the hash stored for it: the prefix, then 32 random bytes
// in unpadded base64url. The hash is of the random bytes.
func newAgentToken() (string, []byte, error) {
	raw := make([]byte, agentTokenBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", nil, fmt.Errorf("agent token: %w", err)
	}
	sum := sha256.Sum256(raw)
	return AgentTokenPrefix + base64.RawURLEncoding.EncodeToString(raw), sum[:], nil
}

// agentTokenHash returns the stored hash of a token, or false when the text
// cannot be one: the prefix, then exactly 32 bytes in canonical unpadded
// base64url.
func agentTokenHash(token string) ([]byte, bool) {
	encoded, ok := strings.CutPrefix(token, AgentTokenPrefix)
	if !ok || len(encoded) != base64.RawURLEncoding.EncodedLen(agentTokenBytes) {
		return nil, false
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(encoded)
	if err != nil || len(raw) != agentTokenBytes {
		return nil, false
	}
	sum := sha256.Sum256(raw)
	return sum[:], true
}
