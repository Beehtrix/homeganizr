package observability_test

import (
	"log/slog"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/homeganizr/homeganizr/backend/internal/logtest"
	"github.com/homeganizr/homeganizr/backend/internal/observability"
)

// A line logged with WithoutRequest names no request and no household, and
// the same context still names them.
func TestWithoutRequestBlanksTheIds(t *testing.T) {
	logger, rec := logtest.New(t)
	logger = slog.New(observability.NewContextHandler(logger.Handler()))
	ctx := observability.WithHouseholdID(observability.WithRequestID(t.Context(), "req-1"), "house-1")

	logger.LogAttrs(ctx, slog.LevelWarn, "with")
	logger.LogAttrs(observability.WithoutRequest(ctx), slog.LevelWarn, "without")

	lines := rec.AtLevel("WARN")
	require.Len(t, lines, 2)
	assert.Equal(t, "req-1", lines[0].Str(observability.KeyRequestID))
	assert.Equal(t, "house-1", lines[0].Str(observability.KeyHouseholdID))
	assert.NotContains(t, lines[1].Attrs, observability.KeyRequestID)
	assert.NotContains(t, lines[1].Attrs, observability.KeyHouseholdID)
}
