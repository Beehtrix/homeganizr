package main

import (
	"net"
	"strconv"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func composeName(s string) bool {
	{
		if s == "" || len(s) > 63 {
			return false
		}
		for i, r := range s {
			ok := r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || (i > 0 && (r == '-' || r == '_'))
			if !ok {
				return false
			}
		}
		return true
	}
}

func never(int) bool { return false }

func envFor(top string, vars map[string]string) func(string) string {
	return func(k string) string { return vars[k] }
}

// envOf returns the environment mise would build from a block.
func envOf(t *testing.T, text string) map[string]string {
	t.Helper()
	_, v, found := parseBlock(text)
	require.True(t, found)
	e := map[string]string{
		nameKey:                           v[nameKey],
		"HOMEGANIZR_ADDR":                 ":" + v["BACKEND_PORT"],
		metricsAddrKey:                    v[metricsAddrKey],
		"HOMEGANIZR_VALKEY_URL":           "redis://localhost:" + v["VALKEY_PORT"] + "/0",
		"HOMEGANIZR_BACKEND_URL":          "http://localhost:" + v["BACKEND_PORT"],
		"HOMEGANIZR_DATABASE_URL":         "postgres://u:p@localhost:" + v["POSTGRES_PORT"] + "/db",
		"HOMEGANIZR_MIGRATE_DATABASE_URL": "postgres://owner:p@localhost:" + v["POSTGRES_PORT"] + "/db",
		"HOMEGANIZR_TEST_SUPERUSER_URL":   "postgres://admin:p@localhost:" + v["POSTGRES_PORT"] + "/db",
	}
	for _, k := range portNames {
		e[k] = v[k]
	}
	return e
}

func TestProjectNameUniquePerPath(t *testing.T) {
	a, b := projectName("/x/a/feature"), projectName("/x/b/feature")
	assert.NotEqual(t, a, b, "same folder name, different parents")
	assert.NotEqual(t, projectName("/x/Foo.Bar"), projectName("/x/foo-bar"), "names that sanitise equal")
	assert.Equal(t, projectName("/x/a/feature"), a, "stable")
	for _, p := range []string{"/x/Foo Bar.baz", "/x/" + strings.Repeat("long-name_", 30), "/x/---", "/x/é€", "/"} {
		n := projectName(p)
		assert.True(t, composeName(n), "%q -> %q", p, n)
		assert.True(t, strings.HasPrefix(n, "homeganizr-"))
		assert.True(t, strings.HasSuffix(n, "-"+pathHash(p)))
		assert.LessOrEqual(t, len(n), len("homeganizr-")+maxFolderName+1+hashLen)
	}
}

func TestChooseBlock(t *testing.T) {
	first, err := chooseBlock("/x/a", nil, never)
	require.NoError(t, err)
	assert.GreaterOrEqual(t, first, baseBlock)
	assert.Zero(t, (first-baseBlock)%blockSize)

	t.Run("skips a reserved block", func(t *testing.T) {
		got, err := chooseBlock("/x/a", map[int]bool{first + 3: true}, never)
		require.NoError(t, err)
		assert.NotEqual(t, first, got)
	})
	t.Run("skips a busy block", func(t *testing.T) {
		got, err := chooseBlock("/x/a", nil, func(p int) bool { return p == first+6 })
		require.NoError(t, err)
		assert.NotEqual(t, first, got)
	})
	t.Run("fails when none is free", func(t *testing.T) {
		_, err := chooseBlock("/x/a", nil, func(int) bool { return true })
		assert.Error(t, err)
	})
}

func TestPortBusyDetectsWildcardAndLoopback(t *testing.T) {
	for _, addr := range []string{"0.0.0.0:0", "127.0.0.1:0"} {
		l, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp4", addr)
		require.NoError(t, err)
		port := l.Addr().(*net.TCPAddr).Port
		assert.True(t, portBusy(t.Context(), port), addr)
		require.NoError(t, l.Close())
		assert.False(t, portBusy(t.Context(), port), addr)
	}
}

func TestReservedPorts(t *testing.T) {
	text, _, _, err := ensure("/x/a", "", nil, never)
	require.NoError(t, err)
	r := reservedPorts([]string{text, "no block here", ""})
	_, v, _ := parseBlock(text)
	for _, k := range portNames {
		n, _ := strconv.Atoi(v[k])
		assert.True(t, r[n], k)
	}
	assert.Len(t, r, len(portNames))
}

func TestEnsureReservesAcrossWorktrees(t *testing.T) {
	a, _, _, err := ensure("/x/a", "", nil, never)
	require.NoError(t, err)
	// /x/b starts where /x/a was written: with a's ports reserved it must move.
	_, va, _ := parseBlock(a)
	first, _ := chooseBlock("/x/b", nil, never)
	b, _, _, err := ensure("/x/b", "", map[int]bool{first: true}, never)
	require.NoError(t, err)
	_, vb, _ := parseBlock(b)
	assert.NotEqual(t, va["POSTGRES_PORT"], vb["POSTGRES_PORT"])
	assert.NotEqual(t, first, mustAtoi(t, vb["POSTGRES_PORT"]))
}

func mustAtoi(t *testing.T, s string) int {
	n, err := strconv.Atoi(s)
	require.NoError(t, err)
	return n
}

func TestEnsureIdempotent(t *testing.T) {
	base := "POSTGRES_PORT=5432\nHOMEGANIZR_ADDR=:8080\nOTHER=1\n"
	once, disabled, generated, err := ensure("/x/a", base, nil, never)
	require.NoError(t, err)
	assert.True(t, generated)
	assert.Len(t, disabled, 2)
	twice, disabled2, generated2, err := ensure("/x/a", once, nil, func(int) bool { return true })
	require.NoError(t, err)
	assert.Equal(t, once, twice, "valid block kept even if its ports are now busy (they are ours)")
	assert.Empty(t, disabled2)
	assert.False(t, generated2)
}

func TestEnsureWritesMetricsAddressForCleanup(t *testing.T) {
	const top = "/x/a"
	legacy := renderBlock(top, baseBlock)
	for _, tc := range []struct {
		name string
		text string
		kept bool
	}{
		{name: "new worktree", text: metricsAddrKey + "=127.0.0.1:9090\n"},
		{name: "legacy block", text: legacy, kept: true},
		{name: "stale block address", text: strings.Replace(legacy, endMarker, metricsAddrKey+"=127.0.0.1:9090\n"+endMarker, 1), kept: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out, _, generated, err := ensure(top, tc.text, nil, func(p int) bool {
				return tc.kept && p >= baseBlock && p < baseBlock+blockSize
			})
			require.NoError(t, err)
			assert.Equal(t, !tc.kept, generated)

			_, vars, _ := parseBlock(out)
			if tc.kept {
				_, previous, _ := parseBlock(legacy)
				for _, k := range portNames {
					assert.Equal(t, previous[k], vars[k], k)
				}
			}
			assert.Equal(t, "127.0.0.1:"+vars["METRICS_PORT"], vars[metricsAddrKey])
			env := envOf(t, out)
			_, err = cleanArgs(top, out, envFor(top, env))
			require.NoError(t, err)

			env[metricsAddrKey] = "127.0.0.1:9090"
			args, err := cleanArgs(top, out, envFor(top, env))
			require.ErrorContains(t, err, metricsAddrKey)
			assert.Nil(t, args)
		})
	}
}

func TestEnsureBlockOwnsEverything(t *testing.T) {
	base := "POSTGRES_USER=me\n  export  POSTGRES_PORT = 5433 # mine\nHOMEGANIZR_ADDR=:8081\nHOMEGANIZR_DATABASE_URL=postgres://x\nCOMPOSE_PROJECT_NAME=homeganizr\nWEB_PORT=1\n# BACKEND_PORT=9\n"
	out, disabled, _, err := ensure("/x/a", base, nil, never)
	require.NoError(t, err)
	assert.Len(t, disabled, 5)
	assert.Contains(t, out, "POSTGRES_USER=me")
	before, _, _ := strings.Cut(out, beginPrefix)
	for _, l := range strings.Split(before, "\n") {
		if m := assignment.FindStringSubmatch(l); m != nil {
			assert.Equal(t, "POSTGRES_USER", m[1], "no owned assignment outside the block: %q", l)
		}
	}
	assert.Contains(t, out, disabledPrefix+"HOMEGANIZR_ADDR=:8081")
}

func TestEnsureRepairs(t *testing.T) {
	good, _, _, err := ensure("/x/a", "", nil, never)
	require.NoError(t, err)

	t.Run("copied from another worktree", func(t *testing.T) {
		out, _, generated, err := ensure("/x/b", good, nil, never)
		require.NoError(t, err)
		assert.True(t, generated)
		p, v, _ := parseBlock(out)
		assert.Equal(t, "/x/b", p)
		assert.Equal(t, projectName("/x/b"), v[nameKey])
		assert.Equal(t, 1, strings.Count(out, beginPrefix))
	})
	t.Run("missing key", func(t *testing.T) {
		damaged := strings.Replace(good, "POSTGRES_PORT=", "XX=", 1)
		out, _, generated, err := ensure("/x/a", damaged, nil, never)
		require.NoError(t, err)
		assert.True(t, generated)
		assert.NoError(t, validBlockOf(out, "/x/a"))
		assert.Equal(t, 1, strings.Count(out, beginPrefix))
	})
	t.Run("renamed project", func(t *testing.T) {
		damaged := strings.Replace(good, projectName("/x/a"), "homeganizr", 1)
		out, _, generated, err := ensure("/x/a", damaged, nil, never)
		require.NoError(t, err)
		assert.True(t, generated)
		assert.NoError(t, validBlockOf(out, "/x/a"))
	})
	t.Run("no free block", func(t *testing.T) {
		_, _, _, err := ensure("/x/a", "", nil, func(int) bool { return true })
		assert.Error(t, err)
	})
}

func validBlockOf(text, top string) error {
	p, v, _ := parseBlock(text)
	return validBlock(top, p, v)
}

func TestGuard(t *testing.T) {
	top := "/x/a"
	good, _, _, err := ensure(top, "", nil, never)
	require.NoError(t, err)
	env := envOf(t, good)

	assert.NoError(t, guard(top, good, envFor(top, env)))

	t.Run("no block", func(t *testing.T) {
		err := guard(top, "POSTGRES_PORT=5432\n", envFor(top, nil))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "mise run setup")
	})
	t.Run("no file", func(t *testing.T) {
		assert.Error(t, guard(top, "", envFor(top, nil)))
	})
	t.Run("another path", func(t *testing.T) {
		assert.Error(t, guard("/x/b", good, envFor(top, env)))
	})
	t.Run("incomplete", func(t *testing.T) {
		assert.Error(t, guard(top, strings.Replace(good, "VALKEY_PORT=", "X=", 1), envFor(top, env)))
	})
	t.Run("environment overrides", func(t *testing.T) {
		for _, k := range []string{nameKey, "POSTGRES_PORT", "HOMEGANIZR_ADDR", "HOMEGANIZR_DATABASE_URL", "HOMEGANIZR_MIGRATE_DATABASE_URL", "HOMEGANIZR_TEST_SUPERUSER_URL"} {
			e := map[string]string{}
			for a, b := range env {
				e[a] = b
			}
			e[k] = "homeganizr"
			assert.Error(t, guard(top, good, envFor(top, e)), k)
			delete(e, k)
			assert.Error(t, guard(top, good, envFor(top, e)), k)
		}
	})
}

func TestCleanArgs(t *testing.T) {
	top := "/x/a"
	good, _, _, err := ensure(top, "", nil, never)
	require.NoError(t, err)
	env := envOf(t, good)

	args, err := cleanArgs(top, good, envFor(top, env))
	require.NoError(t, err)
	assert.Equal(t, []string{"compose", "-p", projectName(top), "--profile", "app", "down", "--volumes", "--remove-orphans"}, args)

	t.Run("default project", func(t *testing.T) {
		bad := strings.Replace(good, nameKey+"="+projectName(top), nameKey+"=homeganizr", 1)
		e := map[string]string{nameKey: "homeganizr"}
		_, err := cleanArgs(top, bad, envFor(top, e))
		assert.Error(t, err)
	})
	t.Run("missing block", func(t *testing.T) {
		_, err := cleanArgs(top, "", envFor(top, map[string]string{nameKey: "homeganizr"}))
		assert.Error(t, err)
		_, err = cleanArgs(top, "", envFor(top, nil))
		assert.Error(t, err)
	})
	t.Run("another worktree's name", func(t *testing.T) {
		_, err := cleanArgs("/x/b", good, envFor(top, env))
		assert.Error(t, err)
	})
	t.Run("environment disagrees", func(t *testing.T) {
		e := map[string]string{}
		for a, b := range env {
			e[a] = b
		}
		e[nameKey] = "homeganizr"
		_, err := cleanArgs(top, good, envFor(top, e))
		assert.Error(t, err)
	})
}

func TestAddingMailpitPortsKeepsAnExistingBlock(t *testing.T) {
	const top = "/x/a"
	const first = baseBlock
	block := renderBlock(top, first)
	lines := strings.Split(block, "\n")
	var old []string
	for _, line := range lines {
		if !strings.HasPrefix(line, "MAILPIT_") {
			old = append(old, line)
		}
	}
	busy := func(port int) bool { return port < first+7 }
	updated, _, generated, err := ensure(top, strings.Join(old, "\n"), nil, busy)
	require.NoError(t, err)
	require.True(t, generated)
	_, vars, _ := parseBlock(updated)
	assert.Equal(t, first, mustAtoi(t, vars["POSTGRES_PORT"]))
	assert.Equal(t, first+7, mustAtoi(t, vars["MAILPIT_SMTP_PORT"]))
	assert.Equal(t, first+8, mustAtoi(t, vars["MAILPIT_WEB_PORT"]))
}
