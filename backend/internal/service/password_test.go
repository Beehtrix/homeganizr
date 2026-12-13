package service

import (
	"context"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// cheap is a fast configuration for tests; the default one is checked once.
var cheap = PasswordConfig{MemoryKiB: 64, Iterations: 1, Parallelism: 1, MaxConcurrent: 2}

func TestTheDefaultFollowsOWASP(t *testing.T) {
	p, err := NewPasswords(t.Context(), DefaultPasswordConfig(1, DefaultMaxWaiting, DefaultMaxPerClient))
	require.NoError(t, err)
	h, err := p.Hash(t.Context(), "correct horse battery")
	require.NoError(t, err)
	assert.True(t, strings.HasPrefix(h, "$argon2id$v=19$m=19456,t=2,p=1$"), h)
	ok, err := p.Verify(t.Context(), "correct horse battery", h)
	require.NoError(t, err)
	assert.True(t, ok)
}

func TestPasswordsVerify(t *testing.T) {
	p, err := NewPasswords(t.Context(), cheap)
	require.NoError(t, err)
	h, err := p.Hash(t.Context(), "pâté de campagne")
	require.NoError(t, err)
	other, err := p.Hash(t.Context(), "pâté de campagne")
	require.NoError(t, err)
	assert.NotEqual(t, h, other, "each hash has its own salt")

	ok, err := p.Verify(t.Context(), "pâté de campagne", h)
	require.NoError(t, err)
	assert.True(t, ok)
	ok, err = p.Verify(t.Context(), "pate de campagne", h)
	require.NoError(t, err)
	assert.False(t, ok)

	// A hash made with other parameters still verifies: they are stored in it.
	stronger, err := NewPasswords(t.Context(), PasswordConfig{MemoryKiB: 128, Iterations: 2, Parallelism: 1, MaxConcurrent: 1})
	require.NoError(t, err)
	h2, err := stronger.Hash(t.Context(), "pâté de campagne")
	require.NoError(t, err)
	ok, err = p.Verify(t.Context(), "pâté de campagne", h2)
	require.NoError(t, err)
	assert.True(t, ok)

	require.NoError(t, p.VerifyNobody(t.Context(), "anything"))
}

func TestMalformedHashesAreRefused(t *testing.T) {
	p, err := NewPasswords(t.Context(), cheap)
	require.NoError(t, err)
	for _, h := range []string{
		"",
		"$2a$10$abcdefghijklmnopqrstuv",
		"$argon2i$v=19$m=64,t=1,p=1$c2FsdHNhbHQ$a2V5a2V5a2V5a2V5a2V5",
		"$argon2id$v=18$m=64,t=1,p=1$c2FsdHNhbHQ$a2V5a2V5a2V5a2V5a2V5",
		"$argon2id$v=19$m=999999999,t=1,p=1$c2FsdHNhbHQ$a2V5a2V5a2V5a2V5a2V5",
		"$argon2id$v=19$m=64,t=100,p=1$c2FsdHNhbHQ$a2V5a2V5a2V5a2V5a2V5",
		"$argon2id$v=19$m=64,t=1,p=0$c2FsdHNhbHQ$a2V5a2V5a2V5a2V5a2V5",
		"$argon2id$v=19$m=64,t=1,p=1$!!$a2V5a2V5a2V5a2V5a2V5",
		"$argon2id$v=19$m=64,t=1,p=1$c2FsdHNhbHQ$a2V5",
	} {
		_, err := p.Verify(t.Context(), "x", h)
		assert.ErrorIs(t, err, errMalformedHash, h)
	}
}

// No more than MaxConcurrent hashes are computed at once.
func TestHashingIsBounded(t *testing.T) {
	p, err := NewPasswords(t.Context(), PasswordConfig{MemoryKiB: 64, Iterations: 1, Parallelism: 1, MaxConcurrent: 1})
	require.NoError(t, err)

	// While the only slot is held, a hash waits, and gives up with its
	// context.
	require.NoError(t, p.acquire(t.Context()))
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	_, err = p.Hash(ctx, "x")
	require.ErrorIs(t, err, context.DeadlineExceeded)
	p.release()

	var running, most atomic.Int32
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			if err := p.acquire(t.Context()); err != nil {
				return
			}
			n := running.Add(1)
			for {
				m := most.Load()
				if n <= m || most.CompareAndSwap(m, n) {
					break
				}
			}
			time.Sleep(time.Millisecond)
			running.Add(-1)
			p.release()
		})
	}
	wg.Wait()
	assert.Equal(t, int32(1), most.Load())

	_, err = NewPasswords(t.Context(), PasswordConfig{MemoryKiB: 64, Iterations: 1, Parallelism: 1})
	assert.Error(t, err, "at least one slot")
}

// Admit lets in at most MaxConcurrent + MaxWaiting requests, and MaxPerClient
// from one network address, and refuses the rest at once, without waiting.
func TestTheHashingQueueIsBounded(t *testing.T) {
	cfg := cheap
	cfg.MaxConcurrent, cfg.MaxWaiting, cfg.MaxPerClient = 1, 2, 2
	p, err := NewPasswords(t.Context(), cfg)
	require.NoError(t, err)

	a1, err := p.Admit("a")
	require.NoError(t, err)
	a2, err := p.Admit("a")
	require.NoError(t, err)
	_, err = p.Admit("a")
	require.ErrorIs(t, err, ErrHashingClientBusy, "a third from one address")
	b1, err := p.Admit("b")
	require.NoError(t, err)
	_, err = p.Admit("c")
	require.ErrorIs(t, err, ErrHashingQueueFull, "one hashing and two waiting: full")

	a1()
	a1() // a second release gives back nothing more
	c1, err := p.Admit("c")
	require.NoError(t, err, "a place came free")
	_, err = p.Admit("d")
	require.ErrorIs(t, err, ErrHashingQueueFull, "the double release did not free a place")
	a2()
	b1()
	c1()
	admitted := 0
	for range 3 {
		release, err := p.Admit("e")
		if err != nil {
			require.ErrorIs(t, err, ErrHashingClientBusy)
			continue
		}
		admitted++
		defer release()
	}
	assert.Equal(t, 2, admitted, "every place given back: one address has its two again, and no more")
}

// A remembered device has one try admitted at a time, outside the caps that
// an address and the waiting room put on everybody else; the place is given
// back once, however many times release is called.
func TestARememberedDeviceHasOneAdmittedTryAtATime(t *testing.T) {
	cfg := cheap
	cfg.MaxWaiting, cfg.MaxPerClient = 1, 1
	p, err := NewPasswords(t.Context(), cfg)
	require.NoError(t, err)
	// The caps are full for everybody else.
	r1, err := p.Admit("client")
	require.NoError(t, err)
	defer r1()
	_, err = p.Admit("client")
	require.ErrorIs(t, err, ErrHashingClientBusy)

	first, err := p.AdmitRemembered("device-a")
	require.NoError(t, err, "not subject to the address cap")
	_, err = p.AdmitRemembered("device-a")
	require.ErrorIs(t, err, ErrHashingDeviceBusy, "a second try of the same device is turned away")
	other, err := p.AdmitRemembered("device-b")
	require.NoError(t, err, "another device is not")
	other()

	first()
	first() // twice: harmless
	again, err := p.AdmitRemembered("device-a")
	require.NoError(t, err, "the place was given back")
	first() // a stale release does not free the place of the new try
	_, err = p.AdmitRemembered("device-a")
	require.ErrorIs(t, err, ErrHashingDeviceBusy)
	again()
	again, err = p.AdmitRemembered("device-a")
	require.NoError(t, err)
	again()
}
