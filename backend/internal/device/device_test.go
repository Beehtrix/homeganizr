package device_test

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/device"
)

func TestAMarkerHashesTheSameWayEveryTime(t *testing.T) {
	marker, hash, err := device.NewMarker()
	require.NoError(t, err)
	assert.Len(t, marker, device.MarkerChars)
	got, ok := device.Hash(marker)
	require.True(t, ok)
	assert.Equal(t, hash, got)
	other, _, err := device.NewMarker()
	require.NoError(t, err)
	assert.NotEqual(t, marker, other)
}

func TestACookieThatIsMalformedTooLongOrDuplicatedIsIgnoredWhole(t *testing.T) {
	var ms []string
	for range 6 {
		m, _, err := device.NewMarker()
		require.NoError(t, err)
		ms = append(ms, m)
	}
	for name, value := range map[string]string{
		"empty":          "",
		"not base64":     strings.Repeat("!", device.MarkerChars),
		"too short":      ms[0][:device.MarkerChars-1],
		"too long":       ms[0] + "A",
		"one bad of two": ms[0] + "." + ms[1][:10],
		"six markers":    strings.Join(ms, "."),
		"the same twice": ms[0] + "." + ms[0],
		"empty entry":    ms[0] + ".",
		"padded":         ms[0] + "=",
		"oversized":      strings.Repeat("a", 4096),
		"with a space":   ms[0] + " " + ms[1],
	} {
		got, ok := device.Parse(value)
		assert.False(t, ok, name)
		assert.Nil(t, got, name)
	}
	got, ok := device.Parse(strings.Join(ms[:5], "."))
	assert.True(t, ok, "five markers are allowed")
	assert.Equal(t, ms[:5], got)
}

// The last character of a 32-byte value written in base64 has two spare bits
// (the other four bits are data: 16 values): only the spellings with the
// spare bits clear are accepted, so one value has one spelling.
func TestAMarkerHasOneSpelling(t *testing.T) {
	marker, _, err := device.NewMarker()
	require.NoError(t, err)
	accepted := 0
	for _, c := range "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" {
		if _, ok := device.Hash(marker[:device.MarkerChars-1] + string(c)); ok {
			accepted++
		}
	}
	assert.Equal(t, 16, accepted)
}

func TestTheNextMarkersKeepOthersReplaceOneAndDropTheFirstPastFive(t *testing.T) {
	var ms []string
	for range 7 {
		m, _, err := device.NewMarker()
		require.NoError(t, err)
		ms = append(ms, m)
	}
	assert.Equal(t, []string{ms[0], ms[1], ms[2]}, device.Next([]string{ms[0], ms[1]}, "", ms[2], nil))
	assert.Equal(t, []string{ms[0], ms[2]}, device.Next([]string{ms[0], ms[1]}, ms[1], ms[2], nil), "the replaced marker goes")
	assert.Equal(t, ms[2:7], device.Next(ms[1:6], "", ms[6], nil), "a sixth drops the first")
	assert.Equal(t, []string{ms[0]}, device.Next(nil, "", ms[0], nil))
}

// A marker that belongs to nothing gives way before a live one, whatever its
// place; with every marker live, or none looked at, the first goes.
func TestTheNextMarkersDropOneThatBelongsToNothingFirst(t *testing.T) {
	var ms []string
	for range 7 {
		m, _, err := device.NewMarker()
		require.NoError(t, err)
		ms = append(ms, m)
	}
	live := map[string]bool{ms[0]: true, ms[1]: true, ms[2]: true, ms[3]: true, ms[4]: true}
	assert.Equal(t, []string{ms[0], ms[1], ms[2], ms[4], ms[5]}, device.Next(ms[:5], "", ms[5], map[string]bool{ms[0]: true, ms[1]: true, ms[2]: true, ms[4]: true}),
		"the one that is not live goes, not the first")
	assert.Equal(t, []string{ms[1], ms[2], ms[3], ms[4], ms[5]}, device.Next(ms[:5], "", ms[5], live), "all live: the first goes")
	assert.Equal(t, []string{ms[1], ms[2], ms[3], ms[4], ms[5]}, device.Next(ms[:5], "", ms[5], nil), "not looked at: the first goes")
	assert.Equal(t, []string{ms[0], ms[1], ms[2], ms[3], ms[5]}, device.Next(ms[:5], ms[4], ms[5], map[string]bool{}),
		"the replaced marker made the room: nothing else goes")
}

func TestFamiliesAreWorkedOutFromTheUserAgent(t *testing.T) {
	for _, tc := range []struct{ ua, browser, system string }{
		{"Mozilla/5.0 (X11; Linux x86_64; rv:109.0) Gecko/20100101 Firefox/121.0", "firefox", "linux"},
		{"Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:121.0) Gecko/20100101 Firefox/121.0", "firefox", "mac"},
		{"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36", "chrome", "windows"},
		{"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0", "edge", "windows"},
		{"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15", "safari", "mac"},
		{"Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1", "safari", "ios"},
		{"Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0.6099.119 Mobile/15E148 Safari/604.1", "chrome", "ios"},
		{"Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/121.0 Mobile/15E148 Safari/605.1.15", "firefox", "ios"},
		{"Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.144 Mobile Safari/537.36", "chrome", "android"},
		{"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 OPR/106.0.0.0", "other", "windows"},
		{"curl/8.4.0", "other", "other"},
		{"", "other", "other"},
	} {
		browser, system := device.Classify(tc.ua)
		assert.Equal(t, tc.browser, browser, tc.ua)
		assert.Equal(t, tc.system, system, tc.ua)
	}
	browser, system := device.Classify(strings.Repeat("x", 100000))
	assert.Equal(t, "other", browser)
	assert.Equal(t, "other", system)
}
