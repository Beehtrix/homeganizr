// Package device holds what a request says about the browser it comes from,
// for the remembered devices (docs/tenancy.md, "Remembered devices"): the
// markers its devices cookie carries, the family of browser and system its
// User-Agent names, and the cookie the answer sets when a session starts.
//
// A marker is a random 32-byte value, written in unpadded URL-safe base64. It
// is never a credential: no operation reads a member from it without the
// password. Only its SHA-256 is stored.
//
// Nothing here is logged: a marker, its hash and a User-Agent are never
// written to a log line.
package device

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"slices"
	"strings"
	"sync"
)

const (
	// MaxMarkers is how many markers one browser's cookie holds: one per
	// member who signed in there, the most recent last.
	MaxMarkers = 5
	// markerBytes is the size of a marker's random value.
	markerBytes = 32
	// MarkerChars is the length of a marker as the cookie carries it.
	MarkerChars = 43 // base64.RawURLEncoding.EncodedLen(markerBytes)
	// Separator joins the markers in the cookie's value. It is not in the
	// markers' alphabet, and a cookie value may hold it.
	Separator = "."
)

// NewMarker returns a new marker, as the browser keeps it, and the hash that
// is stored for it.
func NewMarker() (string, []byte, error) {
	raw := make([]byte, markerBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", nil, fmt.Errorf("device marker: %w", err)
	}
	sum := sha256.Sum256(raw)
	return base64.RawURLEncoding.EncodeToString(raw), sum[:], nil
}

// Hash returns the stored hash of a marker, or false when the value cannot be
// one.
func Hash(marker string) ([]byte, bool) {
	if len(marker) != MarkerChars {
		return nil, false
	}
	raw, err := base64.RawURLEncoding.DecodeString(marker)
	// Strict: a value whose last character carries bits a 32-byte value does
	// not have would otherwise decode to a marker another string also
	// decodes to.
	if err != nil || len(raw) != markerBytes || base64.RawURLEncoding.EncodeToString(raw) != marker {
		return nil, false
	}
	sum := sha256.Sum256(raw)
	return sum[:], true
}

// Parse reads a devices cookie's value: up to MaxMarkers markers joined by
// Separator. A value that is empty, malformed, too long, holds more than
// MaxMarkers markers or the same marker twice is ignored whole: nil, false.
func Parse(value string) ([]string, bool) {
	if value == "" || len(value) > MaxMarkers*MarkerChars+(MaxMarkers-1)*len(Separator) {
		return nil, false
	}
	markers := strings.Split(value, Separator)
	if len(markers) > MaxMarkers {
		return nil, false
	}
	for i, m := range markers {
		if _, ok := Hash(m); !ok || slices.Contains(markers[:i], m) {
			return nil, false
		}
	}
	return markers, true
}

// Format is the cookie value that carries markers.
func Format(markers []string) string { return strings.Join(markers, Separator) }

// Hashes returns the stored hashes of markers, which must all be valid.
func Hashes(markers []string) [][]byte {
	out := make([][]byte, 0, len(markers))
	for _, m := range markers {
		if h, ok := Hash(m); ok {
			out = append(out, h)
		}
	}
	return out
}

// Next is the markers the browser keeps after a sign-in that made the marker
// added: the presented ones, except replaced (the marker the device had; ""
// for none), then added last. When there would be more than MaxMarkers, one
// goes: the first that live says belongs to nothing, else the first. live is
// nil when it was not looked at: then the first goes. A marker that belongs
// to nothing is one the server cannot tell from a live marker of another
// household, which it does not see.
func Next(presented []string, replaced, added string, live map[string]bool) []string {
	out := make([]string, 0, MaxMarkers+1)
	for _, m := range presented {
		if m != replaced && m != added {
			out = append(out, m)
		}
	}
	for len(out) >= MaxMarkers {
		drop := 0
		if live != nil {
			for i, m := range out {
				if !live[m] {
					drop = i
					break
				}
			}
		}
		out = slices.Delete(out, drop, drop+1)
	}
	return append(out, added)
}

// Families of browser and system, the closed lists a device is labelled with.
const (
	BrowserFirefox = "firefox"
	BrowserChrome  = "chrome"
	BrowserSafari  = "safari"
	BrowserEdge    = "edge"
	SystemWindows  = "windows"
	SystemMac      = "mac"
	SystemLinux    = "linux"
	SystemAndroid  = "android"
	SystemIOS      = "ios"
	Other          = "other"
)

// maxUserAgentChars bounds what is looked at of a User-Agent header.
const maxUserAgentChars = 512

// Classify names the family of browser and of system a User-Agent describes,
// "other" for what it cannot tell. The header itself is never kept.
func Classify(userAgent string) (browser, system string) {
	ua := userAgent
	if len(ua) > maxUserAgentChars {
		ua = ua[:maxUserAgentChars]
	}
	has := func(parts ...string) bool {
		for _, p := range parts {
			if strings.Contains(ua, p) {
				return true
			}
		}
		return false
	}
	switch {
	// Edge and Opera say "Chrome" too, so they are looked for first; every
	// browser on iOS is WebKit and says so with its own token.
	case has("Edg/", "EdgA/", "EdgiOS/", "Edge/"):
		browser = BrowserEdge
	case has("OPR/", "Opera", "OPiOS/"):
		browser = Other
	case has("Firefox/", "FxiOS/"):
		browser = BrowserFirefox
	case has("Chrome/", "CriOS/", "Chromium/"):
		browser = BrowserChrome
	case has("Safari/") && has("Version/"):
		browser = BrowserSafari
	default:
		browser = Other
	}
	switch {
	// iPhone and iPad say "like Mac OS X", and Android says "Linux".
	case has("iPhone", "iPad", "iPod"):
		system = SystemIOS
	case has("Android"):
		system = SystemAndroid
	case has("Windows"):
		system = SystemWindows
	case has("Macintosh", "Mac OS X"):
		system = SystemMac
	case has("Linux", "X11", "CrOS"):
		system = SystemLinux
	default:
		system = Other
	}
	return browser, system
}

// Request is what a request says about its browser.
type Request struct {
	// Markers are the valid markers of its devices cookie, as the cookie
	// holds them (the most recent last). Nil when the cookie is absent or
	// ignored.
	Markers []string
	// UserAgent is the User-Agent header, to be classified and dropped.
	UserAgent string
}

type requestKey struct{}

// With returns ctx carrying what the request says about its browser.
func With(ctx context.Context, r Request) context.Context {
	return context.WithValue(ctx, requestKey{}, r)
}

// From returns what ctx says about its request's browser: the zero Request
// when nothing, which is a browser with no markers and an unknown family.
func From(ctx context.Context) Request {
	r, _ := ctx.Value(requestKey{}).(Request)
	return r
}

// Cookie holds the devices cookie an answer is to set, once the operation has
// succeeded. The pipeline writes it with the answer's headers only when the
// status is a success, so that no refusal ever sets it.
type Cookie struct {
	mu      sync.Mutex
	markers []string
	set     bool
}

type cookieKey struct{}

// WithCookie returns ctx carrying c, which the operation fills with Set.
func WithCookie(ctx context.Context, c *Cookie) context.Context {
	return context.WithValue(ctx, cookieKey{}, c)
}

// Set asks the answer to set the devices cookie to markers. Without a Cookie
// in ctx (an MCP call, a test of a service) it does nothing.
func Set(ctx context.Context, markers []string) {
	c, _ := ctx.Value(cookieKey{}).(*Cookie)
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.markers, c.set = slices.Clone(markers), true
}

// Pending returns the markers the answer is to set, and whether it is to.
func (c *Cookie) Pending() ([]string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.markers), c.set
}
