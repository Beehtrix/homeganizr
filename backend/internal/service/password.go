package service

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"sync"

	"golang.org/x/crypto/argon2"
)

// PasswordConfig sets how passwords are hashed: argon2id, with the cost
// parameters stored in each hash, so they can be raised later and the old
// hashes still verify.
type PasswordConfig struct {
	MemoryKiB   uint32
	Iterations  uint32
	Parallelism uint8
	// MaxConcurrent bounds how many hashes are computed at once, so that a
	// burst of sign-ins cannot exhaust memory: each one holds MemoryKiB.
	MaxConcurrent int
	// MaxWaiting bounds how many requests may be admitted (Admit) beyond
	// MaxConcurrent, waiting for their turn; MaxPerClient how many one
	// network address may have admitted at once. Beyond either a request is
	// refused at once rather than queued, so a flood cannot make the queue
	// longer than a request may wait. Zero means no bound (tests that only
	// hash).
	MaxWaiting   int
	MaxPerClient int
}

// DefaultPasswordConfig follows the OWASP Password Storage Cheat Sheet's
// argon2id configuration: 19 MiB of memory, 2 iterations, 1 degree of
// parallelism.
func DefaultPasswordConfig(maxConcurrent, maxWaiting, maxPerClient int) PasswordConfig {
	return PasswordConfig{
		MemoryKiB: 19 * 1024, Iterations: 2, Parallelism: 1,
		MaxConcurrent: maxConcurrent, MaxWaiting: maxWaiting, MaxPerClient: maxPerClient,
	}
}

// The defaults of passwords.max-waiting and passwords.max-per-address. With
// the default 4 hashes at once, about 30 ms each, 64 waiting requests are
// served in about half a second, far inside the 15 s request deadline. Three
// at once from one address leaves room for a household behind one router
// signing in together, and none for one address to fill the queue.
const (
	DefaultMaxWaiting   = 64
	DefaultMaxPerClient = 3
)

// Why Admit refuses a request.
var (
	ErrHashingQueueFull  = errors.New("too many requests are waiting to hash a password")
	ErrHashingClientBusy = errors.New("this network address already has as many requests hashing or waiting as it may")
	// ErrHashingDeviceBusy: a remembered device already has a try hashing or
	// waiting on this instance.
	ErrHashingDeviceBusy = errors.New("this remembered device already has a request hashing or waiting")
)

const (
	saltBytes = 16
	keyBytes  = 32
)

// Bounds on the parameters a stored hash may ask for, so that a damaged or
// tampered hash cannot make one verification take the server down.
const (
	maxMemoryKiB   = 256 * 1024
	maxIterations  = 16
	maxParallelism = 16
)

// errMalformedHash is a stored hash that cannot be read.
var errMalformedHash = errors.New("password hash is malformed")

// Passwords hashes and verifies passwords.
type Passwords struct {
	cfg   PasswordConfig
	slots chan struct{}
	// admitted counts the requests Admit let in and that have not released
	// their place, in all and per network address.
	mu       sync.Mutex
	admitted int
	byClient map[string]int
	// remembered holds the remembered devices that have a try in flight.
	remembered map[string]struct{}
	// dummy is a hash of a random password, verified when the email is
	// unknown so that the answer takes as long as for a wrong password.
	dummy string
}

// NewPasswords returns the hasher. It computes the dummy hash once.
func NewPasswords(ctx context.Context, cfg PasswordConfig) (*Passwords, error) {
	if cfg.MaxConcurrent < 1 {
		return nil, errors.New("passwords: at least one hash must be allowed at a time")
	}
	p := &Passwords{cfg: cfg, slots: make(chan struct{}, cfg.MaxConcurrent), byClient: map[string]int{}, remembered: map[string]struct{}{}}
	random := make([]byte, 32)
	if _, err := rand.Read(random); err != nil {
		return nil, fmt.Errorf("passwords: %w", err)
	}
	dummy, err := p.Hash(ctx, base64.RawStdEncoding.EncodeToString(random))
	if err != nil {
		return nil, err
	}
	p.dummy = dummy
	return p, nil
}

// Admit gives a request from client (a network address, as limits are kept
// by) a place in the hashing queue, for everything it will hash. It refuses
// at once, without waiting, when the queue already holds MaxConcurrent +
// MaxWaiting requests (ErrHashingQueueFull) or client already has
// MaxPerClient (ErrHashingClientBusy). release gives the place back; call it
// once, when the request is done.
func (p *Passwords) Admit(client string) (release func(), err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cfg.MaxPerClient > 0 && p.byClient[client] >= p.cfg.MaxPerClient {
		return nil, ErrHashingClientBusy
	}
	if p.cfg.MaxWaiting > 0 && p.admitted >= p.cfg.MaxConcurrent+p.cfg.MaxWaiting {
		return nil, ErrHashingQueueFull
	}
	p.admitted++
	p.byClient[client]++
	var once sync.Once
	return func() {
		once.Do(func() {
			p.mu.Lock()
			defer p.mu.Unlock()
			p.admitted--
			if p.byClient[client]--; p.byClient[client] <= 0 {
				delete(p.byClient, client)
			}
		})
	}, nil
}

// AdmitRemembered is Admit for a try from a remembered device (docs/tenancy.md,
// "Remembered devices"). It is not subject to MaxPerClient or MaxWaiting: a
// crowd at the member's own address, or filling the waiting room, cannot have
// it refused, and it takes no place from them. It still waits for one of the
// MaxConcurrent hashes when it hashes, and one device has at most one try
// admitted at a time on this instance (ErrHashingDeviceBusy otherwise, at
// once). device is the device's id. release gives the place back; call it
// once, when the try is done.
func (p *Passwords) AdmitRemembered(device string) (release func(), err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, busy := p.remembered[device]; busy {
		return nil, ErrHashingDeviceBusy
	}
	p.remembered[device] = struct{}{}
	var once sync.Once
	return func() {
		once.Do(func() {
			p.mu.Lock()
			defer p.mu.Unlock()
			delete(p.remembered, device)
		})
	}, nil
}

// acquire waits for a hashing slot, or for ctx to end.
func (p *Passwords) acquire(ctx context.Context) error {
	select {
	case p.slots <- struct{}{}:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("wait for a password hashing slot: %w", ctx.Err())
	}
}

func (p *Passwords) release() { <-p.slots }

// Hash returns password's argon2id hash in the usual encoding:
// $argon2id$v=19$m=<KiB>,t=<iterations>,p=<parallelism>$<salt>$<key>.
func (p *Passwords) Hash(ctx context.Context, password string) (string, error) {
	salt := make([]byte, saltBytes)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("password salt: %w", err)
	}
	if err := p.acquire(ctx); err != nil {
		return "", err
	}
	key := argon2.IDKey([]byte(password), salt, p.cfg.Iterations, p.cfg.MemoryKiB, p.cfg.Parallelism, keyBytes)
	p.release()
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s", argon2.Version, p.cfg.MemoryKiB, p.cfg.Iterations, p.cfg.Parallelism,
		base64.RawStdEncoding.EncodeToString(salt), base64.RawStdEncoding.EncodeToString(key)), nil
}

// Verify reports whether password matches the encoded hash, with the
// parameters the hash names.
func (p *Passwords) Verify(ctx context.Context, password, encoded string) (bool, error) {
	h, err := decodeHash(encoded)
	if err != nil {
		return false, err
	}
	if err := p.acquire(ctx); err != nil {
		return false, err
	}
	key := argon2.IDKey([]byte(password), h.salt, h.iterations, h.memory, h.parallelism, uint32(len(h.key))) //nolint:gosec // decodeHash bounds the key length
	p.release()
	return subtle.ConstantTimeCompare(key, h.key) == 1, nil
}

// VerifyNobody spends the time of a verification that fails, for an email
// no member has.
func (p *Passwords) VerifyNobody(ctx context.Context, password string) error {
	_, err := p.Verify(ctx, password, p.dummy)
	return err
}

type decodedHash struct {
	memory, iterations uint32
	parallelism        uint8
	salt, key          []byte
}

func decodeHash(encoded string) (decodedHash, error) {
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[0] != "" || parts[1] != "argon2id" {
		return decodedHash{}, errMalformedHash
	}
	var version int
	if _, err := fmt.Sscanf(parts[2], "v=%d", &version); err != nil || version != argon2.Version {
		return decodedHash{}, errMalformedHash
	}
	var h decodedHash
	var parallelism uint32
	if _, err := fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &h.memory, &h.iterations, &parallelism); err != nil {
		return decodedHash{}, errMalformedHash
	}
	if h.memory < 8 || h.memory > maxMemoryKiB || h.iterations < 1 || h.iterations > maxIterations ||
		parallelism < 1 || parallelism > maxParallelism {
		return decodedHash{}, errMalformedHash
	}
	h.parallelism = uint8(parallelism)
	var err error
	if h.salt, err = base64.RawStdEncoding.DecodeString(parts[4]); err != nil || len(h.salt) < 8 {
		return decodedHash{}, errMalformedHash
	}
	if h.key, err = base64.RawStdEncoding.DecodeString(parts[5]); err != nil || len(h.key) < 16 || len(h.key) > 64 {
		return decodedHash{}, errMalformedHash
	}
	return h, nil
}
