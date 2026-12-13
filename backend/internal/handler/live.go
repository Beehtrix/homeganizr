package handler

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/homeganizr/homeganizr/backend/internal/api"
	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/events"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/service"
)

// Live is what the handler needs from the live hub.
type Live interface {
	Reserve(ctx context.Context, id auth.Identity) (*events.Reservation, error)
}

// WithLive gives the handler the live hub, which openLive needs. It returns
// h.
func (h *Handler) WithLive(live Live) *Handler {
	h.live = live
	return h
}

// Error codes of openLive (see the contract).
const (
	codeTooManyConnections = "too_many_connections"
	codeUnavailable        = "unavailable"
)

// errLiveNotWired: openLive reached without the hub or without its HTTP
// request, which the pipeline hands every operation answering 101.
var errLiveNotWired = errors.New("live connection: the hub or the upgrade request is missing")

// OpenLive opens the member's live connection. The pipeline has already
// refused a request from another origin (403 cross_origin) and one without
// a signed-in member (401 not_signed_in), before any upgrade. Here: a
// request that is not a WebSocket handshake is refused with 400, a member
// at the connection limit with 429, and a handshake the hub cannot take
// (shutting down, or the instance at its limit) with 503; otherwise the
// answer upgrades the connection, which the hub then serves. It never
// returns the generated OpenLive101Response, which writes 101 without
// upgrading anything.
func (h *Handler) OpenLive(ctx context.Context, _ gen.OpenLiveRequestObject) (gen.OpenLiveResponseObject, error) {
	r, ok := api.UpgradeRequest(ctx)
	if !ok || h.live == nil {
		return nil, errLiveNotWired
	}
	id, ok := auth.From(ctx)
	if !ok {
		return nil, errLiveNotWired
	}
	if !isWebSocketHandshake(r) {
		return gen.OpenLive400JSONResponse(refuse(ctx, refusal{
			status: http.StatusBadRequest, code: codeInvalidRequest, id: i18n.ErrorContractRequestMismatch,
		})), nil
	}
	slot, err := h.live.Reserve(ctx, id)
	switch {
	case errors.Is(err, events.ErrTooManyConnections):
		return gen.OpenLive429JSONResponse(refuse(ctx, refusal{
			status: http.StatusTooManyRequests, code: codeTooManyConnections, id: i18n.ErrorTooManyRequests,
		})), nil
	case errors.Is(err, events.ErrStopped):
		return gen.OpenLive503JSONResponse(refuse(ctx, refusal{
			status: http.StatusServiceUnavailable, code: codeUnavailable, id: i18n.ErrorUnavailableDependency,
		})), nil
	case errors.Is(err, events.ErrFull):
		// Not a refusal line per handshake: the hub logs these, at most
		// once a minute with their count.
		return gen.OpenLive503JSONResponse(gen.Error{
			Code: codeUnavailable, Message: i18n.RenderContext(ctx, i18n.ErrorUnavailableDependency, nil),
		}), nil
	case err != nil:
		return nil, err
	}
	return liveUpgrade{r: r, slot: slot}, nil
}

// liveUpgrade is the 101 answer: it hands the connection to the hub. The
// generated OpenLive101Response only writes a status, and an upgrade needs
// the request and the hijacked connection, so the answer is this type,
// which the generated strict handler calls like any other.
type liveUpgrade struct {
	r    *http.Request
	slot *events.Reservation
}

func (u liveUpgrade) VisitOpenLiveResponse(w http.ResponseWriter) error {
	ctx := u.r.Context()
	switch err := u.slot.Serve(w, u.r); {
	case errors.Is(err, events.ErrStopped), errors.Is(err, events.ErrRecheck):
		return gen.OpenLive503JSONResponse(refuse(ctx, refusal{
			status: http.StatusServiceUnavailable, code: codeUnavailable, id: i18n.ErrorUnavailableDependency,
		})).VisitOpenLiveResponse(w)
	default:
		return err
	}
}

// isWebSocketHandshake checks what the WebSocket library would refuse with a
// plain-text answer quoting the request's headers: the request must ask, over
// HTTP/1.1, to upgrade to WebSocket version 13 with one key.
func isWebSocketHandshake(r *http.Request) bool {
	return r.ProtoAtLeast(1, 1) && r.Method == http.MethodGet &&
		headerHasToken(r.Header, "Connection", "upgrade") && headerHasToken(r.Header, "Upgrade", "websocket") &&
		r.Header.Get("Sec-WebSocket-Version") == "13" && validWebSocketKey(r.Header.Values("Sec-WebSocket-Key"))
}

// headerHasToken reports whether one of the comma-separated values of the
// header is token, without regard to case.
func headerHasToken(h http.Header, name, token string) bool {
	for _, v := range h.Values(name) {
		for t := range strings.SplitSeq(v, ",") {
			if strings.EqualFold(strings.TrimSpace(t), token) {
				return true
			}
		}
	}
	return false
}

// validWebSocketKey reports whether there is exactly one key, the base64 of
// 16 bytes, checked exactly as the WebSocket library checks it.
func validWebSocketKey(keys []string) bool {
	if len(keys) != 1 {
		return false
	}
	k, err := base64.StdEncoding.DecodeString(strings.TrimSpace(keys[0]))
	return err == nil && len(k) == 16
}

// errUnknownLiveMessage: a message the encoder does not know, or with the
// wrong payload.
var errUnknownLiveMessage = errors.New("live message: unknown type or payload")

// EncodeLive is the hub's encoder: a message in the contract's shape
// (WSMessage), as JSON. me.updated carries the Me resource exactly as getMe
// returns it.
func EncodeLive(m events.Message) ([]byte, error) {
	var msg gen.WSMessage
	var err error
	switch m.Type {
	case events.TypeHello:
		hello, ok := m.Payload.(events.Hello)
		if !ok {
			return nil, errUnknownLiveMessage
		}
		err = msg.FromWSHello(gen.WSHello{Type: gen.Hello, Version: hello.Version})
	case events.TypeMeUpdated:
		me, ok := m.Payload.(service.Me)
		if !ok {
			return nil, errUnknownLiveMessage
		}
		err = msg.FromWSMeUpdated(gen.WSMeUpdated{Type: gen.MeUpdated, Me: meToAPI(me)})
	case events.TypeRoomsChanged:
		err = msg.FromWSRoomsChanged(gen.WSRoomsChanged{Type: gen.RoomsChanged})
	case events.TypeTasksChanged:
		err = msg.FromWSTasksChanged(gen.WSTasksChanged{Type: gen.TasksChanged})
	case events.TypeMembersChanged:
		err = msg.FromWSMembersChanged(gen.WSMembersChanged{Type: gen.MembersChanged})
	case events.TypeInvitesChanged:
		err = msg.FromWSInvitesChanged(gen.WSInvitesChanged{Type: gen.InvitesChanged})
	case events.TypeHouseholdChanged:
		err = msg.FromWSHouseholdChanged(gen.WSHouseholdChanged{Type: gen.HouseholdChanged})
	case events.TypeAgentSettingsChanged:
		err = msg.FromWSAgentSettingsChanged(gen.WSAgentSettingsChanged{Type: gen.AgentSettingsChanged})
	case events.TypeAgentTokensChanged:
		err = msg.FromWSAgentTokensChanged(gen.WSAgentTokensChanged{Type: gen.AgentTokensChanged})
	case events.TypeDevicesChanged:
		err = msg.FromWSDevicesChanged(gen.WSDevicesChanged{Type: gen.DevicesChanged})
	case events.TypeSessionEnded:
		err = msg.FromWSSessionEnded(gen.WSSessionEnded{Type: gen.SessionEnded})
	default:
		return nil, errUnknownLiveMessage
	}
	if err != nil {
		return nil, err
	}
	return json.Marshal(msg)
}
