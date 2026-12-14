// Package lookup carries the email, session token hash, household
// confirmation, invite or password reset token hash, or access token hash a request presents
// before a household is known (and, for a sign-in, the hashes of the device
// markers its browser carries).
// The identity transactor scopes each lookup to those values.
package lookup

import "context"

// Presented is what an identity transaction may look up.
type Presented struct {
	// Email is the stored form of an email (service.StoredEmail).
	Email string
	// SessionHash is the SHA-256 of a session token.
	SessionHash []byte
	// ConfirmationHash is the SHA-256 of a household confirmation token.
	ConfirmationHash []byte
	// InviteHash is the SHA-256 of an invite link's token.
	InviteHash []byte
	// AgentTokenHash is the SHA-256 of a personal access token's secret.
	AgentTokenHash []byte
	// PasswordResetHash is the SHA-256 of a password reset link's token.
	PasswordResetHash []byte
	// DeviceHashes are the SHA-256 hashes of the device markers a sign-in
	// presents (at most five), which let it see the devices with those hashes
	// and nothing else.
	DeviceHashes [][]byte
}

type presentedKey struct{}

// WithEmail returns ctx presenting email alongside any existing proof.
func WithEmail(ctx context.Context, email string) context.Context {
	p := From(ctx)
	p.Email = email
	return context.WithValue(ctx, presentedKey{}, p)
}

// WithSession returns ctx presenting the session hash alongside any existing proof.
func WithSession(ctx context.Context, tokenHash []byte) context.Context {
	p := From(ctx)
	p.SessionHash = tokenHash
	return context.WithValue(ctx, presentedKey{}, p)
}

// WithConfirmation returns ctx presenting the confirmation hash alongside any existing proof.
func WithConfirmation(ctx context.Context, tokenHash []byte) context.Context {
	p := From(ctx)
	p.ConfirmationHash = tokenHash
	return context.WithValue(ctx, presentedKey{}, p)
}

// WithInvite returns ctx presenting the invite token hash alongside any existing proof.
func WithInvite(ctx context.Context, tokenHash []byte) context.Context {
	p := From(ctx)
	p.InviteHash = tokenHash
	return context.WithValue(ctx, presentedKey{}, p)
}

// WithAgentToken returns ctx presenting the access token hash alongside any existing proof.
func WithAgentToken(ctx context.Context, tokenHash []byte) context.Context {
	p := From(ctx)
	p.AgentTokenHash = tokenHash
	return context.WithValue(ctx, presentedKey{}, p)
}

// WithPasswordReset returns ctx presenting the password reset token hash alongside any existing proof.
func WithPasswordReset(ctx context.Context, tokenHash []byte) context.Context {
	p := From(ctx)
	p.PasswordResetHash = tokenHash
	return context.WithValue(ctx, presentedKey{}, p)
}

// WithDeviceMarkers returns ctx presenting the hashes of the device markers a
// request carries alongside any existing proof.
func WithDeviceMarkers(ctx context.Context, hashes [][]byte) context.Context {
	p := From(ctx)
	p.DeviceHashes = hashes
	return context.WithValue(ctx, presentedKey{}, p)
}

// From returns what ctx presents; the zero value when nothing.
func From(ctx context.Context) Presented {
	p, _ := ctx.Value(presentedKey{}).(Presented)
	return p
}
