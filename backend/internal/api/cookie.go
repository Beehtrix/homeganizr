package api

import (
	"log/slog"
	"net/http"
	"time"

	"github.com/homeganizr/homeganizr/backend/internal/auth"
	"github.com/homeganizr/homeganizr/backend/internal/device"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
)

// The names of the cookie the web app's session travels in. With the Secure
// attribute (session.cookie-secure, the default) it is SessionCookieName:
// browsers accept a __Host- cookie only when it is Secure, has Path=/ and no
// Domain, so a sibling subdomain cannot set one that the app would read
// (cookie tossing). Plain-HTTP development, without Secure, cannot use the
// prefix and uses InsecureSessionCookieName.
const (
	SessionCookieName         = "__Host-homeganizr_session"
	InsecureSessionCookieName = "homeganizr_session"
)

// SessionCookie is the session's cookie carrier, for the web app: it reads
// the session from the cookie, and writes the cookie when a session starts,
// is renewed or ends. The cookie is HttpOnly (scripts cannot read it),
// SameSite=Lax (a browser does not send it with a cross-site POST, PATCH or
// DELETE), Path=/, without Domain, and Secure unless turned off for
// plain-HTTP development. Only the name that matches the Secure setting is
// read.
//
// Protection against cross-site requests is the cookie's concern, so it
// lives here and not in the authenticator. Three layers:
//   - SameSite=Lax keeps the cookie off cross-site writes;
//   - every body the API takes is JSON (the pipeline refuses anything else),
//     and a cross-origin JSON request needs a CORS preflight the server never
//     grants;
//   - and here, for any method that is not GET, HEAD or OPTIONS, the cookie
//     is ignored unless the browser says the request comes from the app's
//     own origin (Sec-Fetch-Site, or Origin against Host when it is absent:
//     net/http's CrossOriginProtection). That covers what SameSite does not:
//     a sibling subdomain is "same site" but not the same origin.
//
// A request whose cookie is ignored is simply not signed in. The operations
// that set or clear the cookie (signIn, confirmHousehold, signOut) are
// refused outright on the same condition (CheckIssue), so another site can
// neither plant its own session in the browser (login CSRF) nor end one.
type SessionCookie struct {
	secure bool
	name   string
	maxAge time.Duration
	origin *http.CrossOriginProtection
}

// NewSessionCookie returns the carrier. secure sets the cookie's Secure
// attribute; maxAge is how long the browser keeps it (the session's
// lifetime, renewed with the session).
func NewSessionCookie(secure bool, maxAge time.Duration) *SessionCookie {
	name := SessionCookieName
	if !secure {
		name = InsecureSessionCookieName
	}
	return &SessionCookie{secure: secure, name: name, maxAge: maxAge, origin: http.NewCrossOriginProtection()}
}

var (
	_ Carrier      = (*SessionCookie)(nil)
	_ Issuer       = (*SessionCookie)(nil)
	_ UpgradeGuard = (*SessionCookie)(nil)
)

// Name is the cookie's name, which depends on the Secure setting.
func (c *SessionCookie) Name() string { return c.name }

// CheckIssue refuses a request that sets or clears the cookie when the
// browser says it comes from another origin: the check Read applies.
func (c *SessionCookie) CheckIssue(r *http.Request) error { return c.origin.Check(r) }

// CheckUpgrade refuses a WebSocket handshake (a GET) that the browser says
// comes from another origin, by the rule Read applies to a request that
// changes something: a browser sends the cookie with a cross-site handshake,
// and the connection it opens acts for the member as long as it lasts.
//
// A handshake with neither Sec-Fetch-Site nor Origin passes, as it does for
// a state-changing request: every browser sends Origin on a WebSocket
// handshake (RFC 6455, 4.1), so such a request does not come from a browser,
// and a client that is not a browser could send any Origin it likes anyway.
func (c *SessionCookie) CheckUpgrade(r *http.Request) error {
	return c.origin.Check(asStateChanging(r))
}

// asStateChanging is r as the cross-origin rule sees a request that changes
// something: a safe method is never checked, so a GET is looked at as a
// POST. Only the method differs; r itself is untouched.
func asStateChanging(r *http.Request) *http.Request {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		cp := r.WithContext(r.Context())
		cp.Method = http.MethodPost
		return cp
	}
	return r
}

// Read returns the session the cookie carries. On a request that changes
// something and does not come from the app's own origin, the cookie is
// ignored.
func (c *SessionCookie) Read(r *http.Request) (auth.Proof, bool) {
	ck, err := r.Cookie(c.name)
	if err != nil || ck.Value == "" {
		return auth.Proof{}, false
	}
	if err := c.origin.Check(r); err != nil {
		ctx := r.Context()
		observability.FromContext(ctx).LogAttrs(ctx, slog.LevelWarn, "session cookie ignored on a cross-origin request",
			slog.String(observability.KeyMethod, observability.MethodLabel(r.Method)))
		return auth.Proof{}, false
	}
	return auth.Proof{Kind: auth.KindSession, Value: ck.Value}, true
}

// Renewed sends the cookie again, so the browser keeps it as long as the
// session now lasts: its lifetime, or less when the session's absolute end
// comes first.
func (c *SessionCookie) Renewed(w http.ResponseWriter, proof auth.Proof, remaining time.Duration) {
	w.Header().Add("Set-Cookie", c.IssueFor(proof.Value, remaining))
}

// Rejected clears a cookie whose session is unknown or over.
func (c *SessionCookie) Rejected(w http.ResponseWriter, _ auth.Proof) {
	w.Header().Add("Set-Cookie", c.Clear())
}

// Issue is the Set-Cookie value that hands a session to the browser.
func (c *SessionCookie) Issue(token string) string {
	return c.cookie(token, int(c.maxAge/time.Second)).String()
}

// IssueFor is Issue for a session that lasts remaining from now: the cookie
// is kept that long, or for its lifetime when that is less. It is never kept
// past the session's end, and never for less than a second (a Max-Age of zero
// would make the browser drop the attribute).
func (c *SessionCookie) IssueFor(token string, remaining time.Duration) string {
	age := min(c.maxAge, remaining)
	return c.cookie(token, max(1, int(age/time.Second))).String()
}

// Clear is the Set-Cookie value that makes the browser forget the session.
func (c *SessionCookie) Clear() string {
	return c.cookie("", -1).String()
}

func (c *SessionCookie) cookie(value string, maxAge int) *http.Cookie {
	return &http.Cookie{
		Name:     c.name,
		Value:    value,
		Path:     "/",
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   c.secure,
		SameSite: http.SameSiteLaxMode,
	}
}

// The names of the devices cookie (docs/tenancy.md, "Remembered devices"),
// chosen by the Secure setting for the same reason as the session cookie's.
const (
	DevicesCookieName         = "__Host-homeganizr_devices"
	InsecureDevicesCookieName = "homeganizr_devices"
)

// DevicesCookieLifetime is how long the browser keeps the devices cookie: as
// long as a device is remembered without being used.
const DevicesCookieLifetime = 90 * 24 * time.Hour

// DeviceCookie reads and writes the devices cookie: up to five markers, one
// per member who signed in in this browser, which let a sign-in tell a device
// it knows from a new one. HttpOnly, SameSite=Strict, Path=/, without Domain,
// and Secure unless turned off for plain-HTTP development, where only the
// name that matches the setting is read.
//
// It is read by the operations that start a session only (the pipeline gives
// them what it carries, device.Request), and written by those operations when
// they succeed, never by a refusal. It is also sent again, unchanged, with a
// fresh lifetime, whenever a request renews the session (renewDevices), so the
// browser's copy never runs out before the server forgets the device. It is a
// proof of nothing: a marker never signs anybody in.
type DeviceCookie struct {
	secure bool
	name   string
}

// NewDeviceCookie returns the carrier. secure sets the cookie's Secure
// attribute.
func NewDeviceCookie(secure bool) *DeviceCookie {
	name := DevicesCookieName
	if !secure {
		name = InsecureDevicesCookieName
	}
	return &DeviceCookie{secure: secure, name: name}
}

// Name is the cookie's name, which depends on the Secure setting.
func (c *DeviceCookie) Name() string { return c.name }

// Request is what r says about its browser: the markers its devices cookie
// carries (none when it is malformed, too long or holds more than five) and
// its User-Agent.
func (c *DeviceCookie) Request(r *http.Request) device.Request {
	req := device.Request{UserAgent: r.Header.Get("User-Agent")}
	if ck, err := r.Cookie(c.name); err == nil {
		if markers, ok := device.Parse(ck.Value); ok {
			req.Markers = markers
		}
	}
	return req
}

// Issue is the Set-Cookie value that hands markers to the browser.
func (c *DeviceCookie) Issue(markers []string) string {
	return (&http.Cookie{
		Name:     c.name,
		Value:    device.Format(markers),
		Path:     "/",
		MaxAge:   int(DevicesCookieLifetime / time.Second),
		HttpOnly: true,
		Secure:   c.secure,
		SameSite: http.SameSiteStrictMode,
	}).String()
}

// deviceCookieWriter adds the devices cookie to an answer that is a success,
// as the operation asked (device.Set), at the moment the answer's headers are
// written. An operation that is refused asks for nothing, and an answer that
// is not a success never carries it, whatever was asked.
type deviceCookieWriter struct {
	http.ResponseWriter
	cookie  *DeviceCookie
	pending *device.Cookie
	wrote   bool
}

func (w *deviceCookieWriter) WriteHeader(status int) {
	if !w.wrote {
		w.wrote = true
		if status >= 200 && status < 300 {
			if markers, ok := w.pending.Pending(); ok {
				w.Header().Add("Set-Cookie", w.cookie.Issue(markers))
			}
		}
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *deviceCookieWriter) Write(b []byte) (int, error) {
	if !w.wrote {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(b)
}

// Unwrap lets http.ResponseController reach the writer underneath.
func (w *deviceCookieWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }
