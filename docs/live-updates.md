---
title: Live updates over WebSocket
tags:
  - architecture
---

# Live updates over WebSocket

Status: Live delivery runs in process. A shared channel for several instances is planned.

Part of [[architecture]]. See [[product#Live updates]] for member behaviour and [[frontend#Frontend data]] for the browser's query cache.

## Real-time events

- Each WebSocket connection is authenticated and registered under its household, its member and its session.
- Services publish an event with an audience: one session, one member, or the whole household.
- The hub delivers to matching connections. An event about a single thing carries it, so clients update without refetching; an event about a sorted list is a bare signal and the client reads the list again (the table of messages below says which is which).
- The publisher is an interface. In one process it delivers directly; with several instances it goes through a shared channel, without changing the services.
- Clients treat events as hints on top of the HTTP API: after a reconnect they refetch.

What a member sees of this is in [[product#Live updates]]; what a proxy in front of the app must do is in [[deployment#Other requirements]], row "Proxy and live updates". The diagrams below illustrate; the text decides.

The path of a change, from one member's action to the screens that show it. This example sends a preference change to one member. Household events take the same path with a wider audience.

```mermaid
sequenceDiagram
    participant A as Browser A (the member)
    participant API as Request pipeline and handler
    participant S as Service
    participant DB as PostgreSQL
    participant H as Hub (in this process)
    participant B as Browser B (same member, other device)
    A->>API: PATCH /api/v1/me
    API->>S: update the preferences (language, time format)
    S->>DB: write, inside the household transaction
    DB-->>S: committed
    S->>H: publish me.updated, audience: this member
    API-->>A: 200 with the new Me
    H-->>A: me.updated (the sender gets it too)
    H-->>B: me.updated
    Note over B: checked against the generated schema, then the me entry of the query cache is replaced
    Note over H: connections of other households are never candidates
```

With several instances, the hub's place between service and connections is taken by a shared channel (Valkey, see [[#Shared cache and channel]]); it is not used yet.

The life of one connection, as the browser lives it:

```mermaid
stateDiagram-v2
    [*] --> SignedOut
    SignedOut --> Connecting: the me query says a member is signed in
    Connecting --> Open: handshake accepted (origin, then session), hello received, after a drop invalidate all queries and refetch active ones
    Connecting --> Waiting: handshake refused or failed, or no hello within 10s, me is refetched
    Open --> Waiting: connection dropped (sleep, network, restart, slow client)
    Waiting --> Connecting: after a growing, jittered delay
    Open --> Open: message checked and applied
    Open --> SignedOut: session.ended, or sign-out in this window
    Waiting --> SignedOut: me answers not_signed_in
    SignedOut --> [*]
```

On the server, a connection ends for one of these reasons: the session was signed out or ran out (found by the publish at sign-out or by the timed check), the client was too slow or missed a ping, a write to it failed, the browser sent a data frame, its session could not be checked three times in a row, or the server is shutting down.

Decided on 2026-12-06 (the owner's choices are marked; the rest are the orchestrator's):

- **One contract** (owner). There is no second contract file. The message shapes are schemas in `components/schemas` of `api/openapi.yaml`: one union, `WSMessage`, told apart by a `type` property, with an explicit discriminator mapping and a single-value `type` enum on each message. Every schema that describes a WebSocket message is named with the prefix `WS` (owner): `WSMessage`, `WSHello`, `WSMeUpdated`, `WSSessionEnded`. No HTTP operation references them, so `api/oapi-codegen.yaml` sets `output-options: skip-prune: true`; without it the Go generator drops them. `mcpgen` walks operations only, so no tool appears for them. Who sends what, and when, is the table below.
- **The endpoint** is `GET /api/v1/live`, declared in the contract (`x-mcp: false`) so it is routed and authenticated like any operation needing a member: the same authenticator, the same session cookie reader. Without a session it answers 401 `not_signed_in` before any upgrade. A request that is not a well-formed WebSocket handshake (a malformed key included) is answered 400 `invalid_request` in the standard error shape and logged as a refusal, and a handshake during shutdown 503 `unavailable`. The per-request deadline and the server's timeouts cover the handshake only: once upgraded, the connection is detached from the request, net/http clears its deadlines, and it runs on a context of its own, so no other route's limits are loosened. HTTP/2 WebSocket is not offered.
- **Origin.** The upgrade is refused with 403 `cross_origin` unless the request's `Origin` is the app's own, by the same rule, and the same code, the cookie reader applies to state-changing requests. The check runs before the session is looked up, so another site cannot even make the server renew a member's session. A request with neither `Origin` nor `Sec-Fetch-Site` passes, as it does for state-changing requests: a browser always sends `Origin` on a WebSocket handshake, so such a request is not from a browser, and the session cookie is still required. A browser sends cookies on a cross-site WebSocket handshake, so this check is what stops another site from opening a member's socket.
- **Server to browser only.** The browser sends no application messages. Anything it sends beyond protocol frames gets the connection cut at once, without a close frame, as soon as the frame's header arrives; its payload is never read, whatever size it announces. The close codes: 1000 when the session ended, 1001 on shutdown, 1011 after three failed session checks; a browser that sent data, a slow client, a missed ping and a failed write are cut without a close frame.
- **Messages.**

  | `type` | Audience | Sent when | Carries |
  |---|---|---|---|
  | `hello` | The connection | First message after the connection opens | The server's version |
  | `me.updated` | One member | The member's own record changed (today: their language or their [[product#Time format\|time format]]) | The member's `Me` resource, as `GET /api/v1/me` returns it |
  | `rooms.changed` | The whole household | A room was added, renamed, moved or removed (see [[product#Rooms]]) | Nothing. It is a signal: the browser reads `GET /api/v1/rooms` again. Messages are published after the commit and nothing orders them, so a list carried in the message could arrive older than the one on screen; a read made after the signal cannot |
  | `tasks.changed` | The whole household | A task was created, edited, paused, resumed or deleted, an occurrence completed, discarded or brought back (see [[scheduling#Tasks and occurrences]]), or tasks were brought up to date by [[scheduling#Rolling occurrences forward]] | Nothing. A signal, for the same reason as `rooms.changed`: the browser reads `GET /api/v1/now` again, and `GET /api/v1/upcoming` or `GET /api/v1/tasks` when that screen is open, and the task open in an editor is marked stale. Carrying nothing also keeps discards out of what is sent |
  | `members.changed` | The whole household | A member joined or was removed (see [[tenancy#Members and invites]]) | Nothing. A signal: the browser reads `GET /api/v1/members` again. A removal also sends `tasks.changed`, since the member's tasks lost their assignee. |
  | `invites.changed` | One member, the owner | An invite was sent, sent again, withdrawn or redeemed | Nothing. A signal: the owner's browser reads `GET /api/v1/invites` again. |
  | `household.changed` | The whole household | The owner changed the household's time zone (see [[scheduling#The owner changes the time zone]]) | Nothing. A signal: the browser reads `GET /api/v1/me` again for the household's zone. A `tasks.changed` always follows, so Now, Upcoming and All tasks read their lists again. |
  | `agent_settings.changed` | The whole household | The owner changed the household's limits for agents (see [[product#Agent access]]) | Nothing. A signal: the browser reads `GET /api/v1/agent-settings` again. |
  | `agent_tokens.changed` | One member | The member created or revoked a token | Nothing, and never the token. A signal: the member's browser reads `GET /api/v1/agent-tokens` again. |
  | `devices.changed` | One member | A device of the member was added, renewed by a sign-in, removed or forgotten ([[tenancy#Remembered devices]]) | Nothing. A signal: the member's browser reads `GET /api/v1/devices` again. |
  | `session.ended` | One session on sign-out, the affected connection on a timed check, or every session of a removed member | The session ends | Nothing. The server then closes the affected connections. |

- **The sender gets the message too.** An event goes to every matching connection, the one that caused it included: the same member may have other windows, and applying a message twice changes nothing.
- **Tenancy.** A connection holds the tenant context it was opened with. The hub's registry is keyed by household first, and delivery never crosses that key. Anything the socket's code reads from the database goes through the transactors, so the forced row-level security applies as for a request.
- **Limits.** A member may hold `live.max-connections-per-member` (default 10) connections; one more is refused with 429 `too_many_connections`, without `Retry-After`. The whole instance holds at most `live.max-connections` (default 10000); beyond it a handshake is answered 503 `unavailable`, with a Warn at most once a minute. There is no ceiling per household. The 429 reuses the "too many requests" text; a browser cannot read a refused handshake anyway. Each connection has a send queue of 16 messages and a write timeout of 10s; a client too slow to drain it is dropped with a Warn and reconnects. The server pings on a timer (`live.ping-interval`, default 30s) and drops a connection that does not answer. The `live.*` intervals are at least 1s. On shutdown every connection is closed with the "going away" code, before the database pool closes; the write in progress and the close together get 2 seconds, after which the connection is cut. One case takes longer: a connection the server had already decided to end just before the shutdown (a sign-out, say) while a write to a browser that stopped reading was in progress is no longer in the registry, so the shutdown waits for it for at most the write timeout plus those 2 seconds, about 12s; it holds no place meanwhile. **No wait on the browser is unbounded, and none holds a place:** every close exchange is cut if the browser has not answered within 2 seconds; a write waits at most 10s, a ping one ping interval; and a connection gives back its places (the member's and the instance's) the moment the server decides to end it, or within 2 seconds when a `session.ended` is still to be written. A session check has its own timeout, half the interval and at most 10s, and runs apart from the pings. The per-member limit is checked before the instance's, so a member at their own limit gets 429 even when the instance is full. A handshake refused because the instance is full is not logged line by line: the once-a-minute Warn with its count stands for them. A session check that fails for a reason other than the session being gone leaves the connection open until the next check; after three failures in a row the connection is closed without `session.ended`, so the browser reconnects and the handshake decides. The run of failures is logged once at Error, not once a minute.
- **Logging and metrics** follow [[observability#Logging]]: a connection opened and closed at Info with its duration and close reason (ids only), an event and its audience size at Debug, a slow client dropped at Warn. A write that fails because the client went away is normal: the closing line carries the reason. Error is for a message that could not be built or encoded, or a publish that failed inside the server. `homeganizr_live_connections` (gauge) and `homeganizr_live_events_delivered_total` (by message type), never labelled by household.
- **In the browser.** One connection, opened only while a member is signed in. The code is in `web/src/live/`. Reconnects use a growing, jittered delay (1s, doubling to a cap of 30s, each wait drawn between half and all of its step, starting over only once a connection has stayed open 30s after its `hello`), and nothing on screen mentions the connection (owner). An attempt has succeeded once it has opened and received a valid `hello`; one that closes first, or has not got there within 10s, is closed and counts as failed. After any drop or failed attempt, the next `hello` marks every query stale once and the ones on screen are refetched. Since the delays only start over after 30s of staying open, a server that accepts and drops, at any rhythm, cannot cause refetches more often than the growing delays. Stopping a connection detaches its handlers and closes its socket at once, whatever its state; a new connection never waits on an old one. When an attempt fails, only the `me` query is refetched, since a browser cannot see why a handshake was refused; `not_signed_in` there shows sign-in as usual and stops the reconnects. On `session.ended` the cached data is dropped and sign-in is shown. `me.updated` replaces the `me` entry of the query cache (`applyMeUpdated` in `web/src/session/queries.ts`); the language follows from it, and a pending language choice on this device still wins until the server confirms it. Two mechanisms order what reaches the `me` entry (same file). First, a **session epoch**: a counter that goes up on sign-in, household confirmation, invite acceptance and every end of a session. A `me` read, a save's success or refusal, a sign-out's success or failure and the live connection each note the epoch when they start and do nothing if it has changed when they finish, so nothing from one session, or one member, lands in another. The same holds for an answer `not_signed_in`: it ends the session only if its request was sent in the session that is still open. A `me` read that finds a different member than the cache holds means the cookie now belongs to someone else (another tab signed in): it starts a new session, dropping the member's data and any pending choice before the new `me` is stored. A save answer or a live message about another member is ignored. Second, within one epoch, three rules. Newer wins: every snapshot from the server advances a revision counter, and a read or a save answer that started before a later snapshot arrived is not applied (a save answer too old to apply still confirms the pending choice and still counts as newer than any read in flight). When a save's answer cannot be ordered against a read, or arrives after a newer snapshot naming another language, `me` is read once more, so the screen ends on what the account holds. Pending wins: every snapshot from the server (live message, refetch, save answer) has its language replaced by this device's pending choice for that member. Confirmed by the server: any snapshot carrying the pending language ends the pending choice at once, so a lost save answer cannot leave it masking later changes from other devices. A sign-out in this window is recorded when the request starts, so its own `session.ended` cannot be mistaken for a session ended elsewhere; and signing in, confirming a new household or accepting an invite waits for this window's sign-out request to settle, because that request's answer clears the cookie; the sign-out request is given up after 10s, which counts as settled. Sign-in, household confirmation and invite acceptance share one slot (`useCookieRequest`). The slot admits one cookie-setting request at a time. One test, `web/src/session/orderings.test.ts`, runs the orders of a modelled set of these events (about 24,000 cases) and checks the invariants at the end, among them that once nothing is in flight the screen shows what a fresh read returns, plus any pending choice; it does not model everything (real request timeouts, cookies replaced between tabs), which have tests of their own; a new kind of event is added there. The Vite development proxy forwards WebSocket upgrades on `/api` and keeps the page's own `Host` and `Origin`.
- **Validation in the browser** (owner). Each incoming message is checked against a Zod schema generated from the contract by `@hey-api/openapi-ts`, using only its Zod plugin, as part of `mise run generate` and covered by `check-generated`; its version is pinned exactly, because it is before 1.0. The schemas are written for `zod/mini`, the small build of Zod (about 9 kB gzipped added to the app, against about 27 kB for the full one), into `web/src/api/gen/zod.gen.ts`; the generator's settings are in `web/scripts/zod.config.mjs`. Schemas are never written by hand beside the contract. A message that fails the check, or whose `type` this build does not know, is ignored and passed to `reportError`; it never reaches screen code. Ordinary API responses are not validated. Forms will use the same generated schemas; that is its own issue.
- **New version.** The app's build carries its version; `hello` carries the server's. When both are release versions and they differ, the shell shows the "new version" note of `product.md`. Once shown, the note stays until the page is reloaded, whatever a later `hello` says, and across sign-out. A development build, or a server without a release version, never shows it. A release version is `vX.Y.Z` or `X.Y.Z` exactly; a build between tags, a dirty tree, a bare commit hash and `dev` are not. The web build takes its version from `HOMEGANIZR_VERSION` when set, otherwise from the same `git describe` the backend build uses; the development server always runs as `dev`. The note can be seen on the component sheet.

## Session checks

A successful handshake or later authenticated request can renew the session. Signing out publishes `session.ended` to sockets for that session and closes them.

The hub tracks the socket from upgrade through shutdown. Before sending `hello` or joining household broadcasts, it checks the reserved session again with its own timeout. Sign-out, [[tenancy#Members and invites|member removal]] or shutdown can cancel a pending check, free both connection slots immediately and close its socket within the close grace. Shutdown waits for the socket to close. A socket whose check fails or is cancelled closes before `hello`, and the browser rechecks its sign-in.

Before committing a member removal, the hub pauses new activations and ordinary delivery for that member. A write in progress gets 200 milliseconds to finish. The hub cuts any socket still writing and waits up to another 200 milliseconds for that write to stop. If it still cannot drain, the removal rolls back. On a confirmed rollback, delivery resumes. A socket whose queue overflowed during the pause reconnects to refresh its data. On confirmed removal, `session.ended` takes precedence over queued household events and closes the active sockets. Events selected before the pause must still pass the delivery check before they can be written.

If the database does not confirm the commit, a separate check has up to two seconds to take the same household tasks lock and read the member's current state. Delivery stays paused until that check resolves. If the outcome remains unknown, the hub discards queued messages and closes the affected active and pending sockets before resuming delivery. Their browsers reconnect and recheck sign-in.

An open connection rechecks its session through the identity transactor every `live.session-check-interval` (default 1m). The timed check and pings leave the expiry unchanged. An open Now screen's [[product#When a day ends|day-change read]] is an authenticated request and can renew its session. A window with no renewing requests or reconnects can reach expiry after 30 days. On detecting expiry or sign-out handled elsewhere, the server sends `session.ended` and closes the connection. This is the current gap in the [[product#Live updates|open-window sign-in rule]].

A window that receives `session.ended` does not leave at once, unless it is the window where "Sign out" was pressed. It first asks the server who the browser is signed in as (`GET /api/v1/me`, never answered from a cache, one check at a time). Signing in again on a [[tenancy#Remembered devices|remembered device]] replaces that device's earlier session, so another tab of the same browser is told its session ended while the browser already holds the new one. If the answer is the same member, the window stays, reconnects at once and is brought up to date by the new connection's `hello`, as after any reconnect. If the answer is signed out or another member, it goes to sign-in as before. If the check gets no answer, or none within 10 seconds, the window is left as it is and the reconnect's own check decides.

## Shared cache and channel

Valkey (the open-source fork of Redis) runs in the compose file. It is the intended backing for the cache layer and for delivering events between several backend instances. Nothing depends on it yet: the cache stays a pass-through and events are delivered in-process until there is a need.
