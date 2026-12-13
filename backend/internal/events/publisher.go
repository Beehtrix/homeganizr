package events

import (
	"context"

	"github.com/google/uuid"
)

// MessageType is a message's type, the WSMessage discriminator of the
// contract. The set is fixed: it labels a metric.
type MessageType string

// The message types (see the WSMessage schemas of api/openapi.yaml).
const (
	// TypeHello is the first message on every connection; its payload is a
	// Hello.
	TypeHello MessageType = "hello"
	// TypeMeUpdated goes to one member when their own record changed; its
	// payload is the member's resource as the service returns it.
	TypeMeUpdated MessageType = "me.updated"
	// TypeSessionEnded goes to one session when it was signed out or ran
	// out; it has no payload, and the connection is closed after it.
	TypeSessionEnded MessageType = "session.ended"
	// TypeRoomsChanged goes to the whole household when its rooms changed;
	// it has no payload: a screen reads the list again.
	TypeRoomsChanged MessageType = "rooms.changed"
	// TypeTasksChanged goes to the whole household when its tasks or what is
	// on Now changed; it has no payload: a screen reads Now (and an open
	// task) again.
	TypeTasksChanged MessageType = "tasks.changed"
	// TypeMembersChanged goes to the whole household when a person joined or
	// a member was removed; it has no payload: a screen reads the members
	// again.
	TypeMembersChanged MessageType = "members.changed"
	// TypeInvitesChanged goes to the household's owner (a member audience)
	// when the waiting invites changed; it has no payload: the owner's
	// screen reads the invites again.
	TypeInvitesChanged MessageType = "invites.changed"
	// TypeHouseholdChanged goes to the whole household when its time zone
	// changed; it has no payload: a screen reads the household again.
	TypeHouseholdChanged MessageType = "household.changed"
	// TypeAgentSettingsChanged goes to the whole household when its limits
	// on agents changed; it has no payload: a screen reads them again.
	TypeAgentSettingsChanged MessageType = "agent_settings.changed"
	// TypeAgentTokensChanged goes to one member when one of their access
	// tokens was created or revoked; it has no payload: the member's screen
	// reads their tokens again.
	TypeAgentTokensChanged MessageType = "agent_tokens.changed"
	// TypeDevicesChanged goes to one member when one of their devices signed
	// in, signed out, was removed or was forgotten; it has no payload: the
	// member's screen reads their devices again.
	TypeDevicesChanged MessageType = "devices.changed"
)

// messageTypes is every MessageType, for the metric's labels.
var messageTypes = []MessageType{
	TypeHello, TypeMeUpdated, TypeSessionEnded, TypeRoomsChanged, TypeTasksChanged, TypeMembersChanged, TypeInvitesChanged,
	TypeHouseholdChanged, TypeAgentSettingsChanged, TypeAgentTokensChanged, TypeDevicesChanged,
}

// Message is what is pushed: its type and the changed resource, as the
// service holds it. The edge encodes it into the contract's shape (Encoder).
type Message struct {
	Type    MessageType
	Payload any
}

// Hello is the payload of TypeHello.
type Hello struct {
	// Version is the server's version, as the version command prints it.
	Version string
}

// Encoder turns a message into the bytes sent, the contract's WSMessage. It
// is given by the transport layer, which owns the contract's types.
type Encoder func(Message) ([]byte, error)

// audienceKind is which connections an audience reaches.
type audienceKind int

const (
	audienceNone audienceKind = iota
	audienceHousehold
	audienceMember
	audienceSession
)

// String is the audience kind as it is logged.
func (k audienceKind) String() string {
	switch k {
	case audienceHousehold:
		return "household"
	case audienceMember:
		return "member"
	case audienceSession:
		return "session"
	}
	return "none"
}

// Audience is who a message goes to. It always names a household: the hub
// delivers within that household and nowhere else. The zero Audience reaches
// nobody.
type Audience struct {
	kind      audienceKind
	household uuid.UUID
	member    uuid.UUID
	session   string
}

// ToHousehold reaches every connection of the household.
func ToHousehold(householdID uuid.UUID) Audience {
	if householdID == uuid.Nil {
		return Audience{}
	}
	return Audience{kind: audienceHousehold, household: householdID}
}

// ToMember reaches every connection of one member of the household.
func ToMember(householdID, memberID uuid.UUID) Audience {
	if householdID == uuid.Nil || memberID == uuid.Nil {
		return Audience{}
	}
	return Audience{kind: audienceMember, household: householdID, member: memberID}
}

// ToSession reaches the connections opened with one session (sessionKey is
// the hash that identifies it, auth.Identity.SessionKey) of one member of
// the household.
func ToSession(householdID, memberID uuid.UUID, sessionKey []byte) Audience {
	if householdID == uuid.Nil || memberID == uuid.Nil || len(sessionKey) == 0 {
		return Audience{}
	}
	return Audience{kind: audienceSession, household: householdID, member: memberID, session: string(sessionKey)}
}

// Publisher is what the services call after a change. Delivery is
// best-effort and never fails the change: clients refetch after a reconnect,
// so a message lost to a dropped connection costs nothing. Failures are
// logged where they happen.
type Publisher interface {
	Publish(ctx context.Context, to Audience, msg Message)
}
