---
title: Household data and tenancy
tags:
  - architecture
---

# Household data and tenancy

Status: Household isolation, sign-in, remembered devices, email confirmation, password reset, rooms, members, invites and agent tokens are implemented.

Part of [[architecture]]. See [[deployment#Database users]] for operator setup and [[product#People and rooms]] for member behaviour.

## Households and tenancy

One deployment serves many households from one database. A self-hosted install is the same application with one household (or a few).

- Every household-owned row carries a `household_id`.
- A request's household is resolved once into a **tenant context** that travels with the request. Today it comes from the signed-in member: the authenticator (below) finds the session, and the session names the member and the household. A member belongs to exactly one household, so nothing in the address is needed. Resolving by subdomain, custom domain or path prefix remains possible later, as a check added in front; it is not built.
- Repositories take the tenant context and cannot run a household-scoped query without it. Services never write a `household_id` filter by hand.
- The database enforces the same rule a second time with row-level security, so a missed filter returns nothing instead of another household's data. For this to hold:
  - There are two database roles. The **migration role** owns the database, its tables and its functions, and is used only by `homeganizr migrate`. It should not be a superuser, and in every test database it is not ([[#The roles in tests and development]]). The **application role** is used by `serve`; it is not a superuser, owns nothing and cannot bypass row-level security. Each has its own connection setting.
  - **Roles are not created by migrations** (owner's decision, 2026-12-05). In development, a database init script in the Docker setup (`ops/postgres/init/`) creates the migration and application roles when the database is first started, and `mise run db:role`, run by `db:up` and safe to repeat, creates them in a database that already existed. CI creates them in its own step, from the same file (`ops/postgres/roles.sql`). The application role's name is a setting of the migrations (`migrate.app-role`, default `homeganizr_app`). Anywhere else, the operator creates both roles before the first start; [[deployment#Database users]] gives the exact statements. Migrations only grant the application role its rights on the tables they create, and fail with a clear message if the role does not exist.
  - Every table of household data (`households`, `members`, and every later one: tasks, occurrences, rooms, invites) has row-level security enabled **and forced**, with a policy on the transaction-local setting `app.household_id`. An unset value matches no row.
  - **Identity tables are filtered by what the request presents** (orchestrator's decision, 2026-12-05, changed after the database and security reviews). Some questions must be answered before any household is known: which account has this email, which session has this token. `credentials` (email, password hash, member and household ids) and `sessions` (token hash, member and household ids) have row-level security enabled and forced like household tables, with policies keyed on transaction-local settings: a sign-in can read only the row for the normalised email it was given; a request can read, renew or end only the session whose token hash it presents; a household transaction reaches only its own household's rows and cannot insert a row for another. No code path can list or read emails, hashes or sessions across households. Only the **identity transactor** sets the credential-email and session-token lookup settings, and only for its transaction. Ordinary household transactions and identity transactions refuse each other's queries. The [[#Household email confirmation|confirmation transaction]] also sets a pending-confirmation lookup to let it consume the link atomically with signup. A [[#Password reset|password reset]] has its own, `app.password_reset_token_hash`. Joining a household has a lookup of the same kind, `app.invite_token_hash`, set only in a transaction with no household, which can read the one invite whose token hash was presented (see [[#Members and invites]]). Expired sessions are removed by one `SECURITY DEFINER` function with a fixed search path, which only the application role may run: it takes no argument, deletes only sessions that have ended by the database's own clock, across households, and returns how many. It never waits: an expired session that another transaction holds (a removal, a sign-out, a password reset or a renewal) is passed over, and a later sweep deletes it if it is still there, so the count can be lower than the number of expired sessions. Stored emails carry checks that they are in [[#The stored form of an email|the stored form]]. Grants are per column and per command. `sign_in_throttles` and `rate_limits` hold hashed keys only and have no row-level security.
  - `serve` refuses to start when its role could take the policies apart: a superuser; a role that can bypass row-level security or create roles; the owner of the database, a schema or relations in non-system schemas, including through role membership; a role that can create objects in the database or in a schema; a member of PostgreSQL's built-in all-data, maintenance or server-file roles; a role holding TRUNCATE, TRIGGER or REFERENCES on a table; a role with REPLICATION (a copy of the database skips every policy) or CREATEDB; a member of the built-in monitoring roles (`pg_monitor`, `pg_read_all_stats`, `pg_read_all_settings`, `pg_stat_scan_tables`), which show other sessions' queries and settings.
  - PostgreSQL 15 or later is required; `migrate` and `serve` refuse an older server. Migrations pin the search path around their dynamic SQL and name every object with its schema; a migration's down revokes what its up granted. The pool's search path is `public, pg_temp`, so a temporary table cannot hide a real one.
  - Household repositories reach the database only through one helper, the **transactor** (owner's decision, 2026-12-05). A service calls `tx.Do(ctx, func(ctx) error { ... })`; the helper opens a transaction, sets `app.household_id` for that transaction from the tenant context, puts the transaction in the context, and commits or rolls back. The transaction is opened at READ COMMITTED explicitly, whatever the server's default, because the advisory locks taken inside it (see [[#Rooms]]) rely on each statement seeing what was committed before it. Repository methods take their queries from the transaction in the context and return an error if there is none, so no household query can run outside `Do`. Services never import the database driver, and neither services nor handlers may import `internal/store/postgres` (a lint rule refuses it); repository interfaces carry no transaction method, so the cache and metrics layers are unaffected. `repogen` keeps refusing extra exported methods on repository structs. The setting is never made at session level, because connections are pooled.
- The authenticator runs after routing, per operation, in the shared request pipeline, so HTTP and MCP behave the same: an operation the contract marks as needing a member answers 401 `not_signed_in` without one. The contract validator is given a no-op authentication function; it checks the shape of a request, never who sent it.

### The roles in tests and development

**Every test database, on a developer's machine and in CI, is owned and migrated by a role that is not a superuser** (owner's decision, 2026-12-12). PostgreSQL lets a superuser skip row-level security entirely, even when it is forced; a table owner that is not a superuser is bound by it. The functions the migrations own run as the owner, and several depend on policies written for it, `TO CURRENT_USER` at migration time (the table below). With a superuser as owner, a sweep whose policy is missing passes every test and then deletes nothing in a deployment set up as [[deployment#Database users]] recommends. With an ordinary owner the same mistake fails a test.

Three roles exist wherever tests run:

| Role | Development name | What it does | Superuser |
|---|---|---|---|
| Bootstrap | `homeganizr` (the PostgreSQL image's own user; `homeganizr_ci` in CI) | Creates the two roles below, creates and drops test databases, gives each database to the migration role. Tests also use it, by name, to arrange or inspect rows past row-level security. | Yes |
| Migration role | `homeganizr_owner` | Owns each database and runs every migration. Owns the tables and the functions, so the sweeps run as it. | No, and no `BYPASSRLS` |
| Application role | `homeganizr_app` | Used by `serve` and by the tests that act as the app. | No |

```mermaid
flowchart LR
    B[Bootstrap superuser] -- creates --> O[Migration role]
    B -- creates --> A[Application role]
    B -- creates each database, owned by --> O
    O -- runs migrations, owns tables and functions --> DB[(Database)]
    A -- serve and app tests, under the policies --> DB
    O -- sweeps run as the owner, under the owner policies --> DB
```

- The bootstrap role is the only superuser and is used for nothing a deployment does with its migration or application user. In the Go tests it is reached only through `testdb.SuperuserURL`, so a test cannot mistake it for the migration role. Anything that stands in for the owner (running migrations, calling a sweep, `serve` refusing the migration role) uses the real migration role.
- The test helper checks the migration role first and refuses to create a database if that role is a superuser or can bypass row-level security, so the setup cannot quietly go back.
- `backend/internal/store/postgres/owner_rls_test.go` proves the point, in four tests:
  - The migration role has no elevated attribute, owns every table and function, cannot see a member row and cannot insert a household.
  - Each sweep and the roll-forward discovery runs twice on a fresh database. With its owner policies a sweep takes the one expired row and the discovery returns the one household that is due; with those policies dropped the sweep takes nothing and the discovery returns none.
  - The password reset functions run with and without the `password_resets_owner_*` policies, and stop working without them.
  - Every function in `public` that runs with its owner's rights is read from the catalog and compared with a table in the test file, `definerCoverage`, that says how each is covered. **A new owner-run function fails this test until it is added to that table**, so its policies cannot go untested by oversight. One such function belongs to [[live-updates#Real-time events|the version of `Me`]]: `household_zone_moves_members`, the trigger that adds one to `members.version` for every member of a household whose time zone changes. It runs as its owner because the application role does not write that column; the row-level security of `members` still limits it to the household of the transaction.
- The development database follows the same roles. A database created before this rule belonged to the bootstrap superuser; `mise run db:up` hands it to the migration role and keeps its data ([[development#Database roles]]).

What each owner-run function relies on, as the tests establish it:

| Functions | Relies on |
|---|---|
| The sweeps of expired sessions, expired confirmations, expired password reset links and [[#Remembered devices|devices]] unused for 90 days; the roll-forward discovery | Their own owner policies. Without them a sweep deletes nothing and the discovery finds no household. |
| `issue_password_reset`, `reset_member_password`, `supersede_password_resets`, `remove_member` | The `password_resets_owner_*` policies, besides the household's. Without them a link cannot be created, a reset or a retirement does nothing, and a removed member's link is left behind. |
| `hold_credential_verifier`, `remove_room`, `withdraw_invite`, `claim_invite`, `remove_device`, `adopt_session_device` | The household policies only, which bind every role. |

### Rooms

The `rooms` table follows the household rules above and the [[product#Principles|deletion rule]]. Removing a room marks its row with `deleted_at` and `deleted_by` and clears its tasks' room assignment in the same transaction. The row is absent from the room list, ordering and room ceiling. Reusing its name creates a new row.

- *Names* are unique per household ignoring case. The service decides what "the same name" means, not the database, so the rule does not depend on the database's locale: it stores the name in Unicode's composed form (NFC), with every kind of space turned into one ordinary space, runs of spaces reduced to one and the ends trimmed, and beside it a key, `name_key`, computed in this order: the composed name, with every character Unicode marks as ignorable by default removed (joiners, variation selectors and the like), then full case folding (`golang.org/x/text`), then composed again, since removing and folding can undo it. Every writer of the table must compute the key this way; the database does not check it. A unique index on (household, `name_key`) for current rooms holds the rule even if two requests race, and the service turns its refusal into 409 `room_name_taken`. So "Écurie" and "écurie" are one name, as are "straße" and "STRASSE", and an "é" typed as one character or as "e" plus an accent, and "Kitchen" with or without an invisible joiner inside it. A name is 1 to 40 characters, counted on the composed, trimmed name. Refused with 422 `invalid_name`: control characters, line and paragraph separators, and every invisible or blank-rendering character (the table is `backend/internal/service/roomname_chars.go`), with two exceptions that real names need. The zero-width joiner and non-joiner are allowed only between two visible characters, never two in a row (emoji families, Persian; changed with the one-off tasks slice, after its security review, so that a name or a task's text cannot carry a run of them. One joiner between two letters is still accepted wherever it stands, since telling the useful ones apart needs rules per script: a text can therefore carry about one hidden bit per gap, an accepted cost. A joiner before a space or at the end is refused, which costs the old spelling of a few Malayalam word endings); they never count as a visible character and never make a different name. The two emoji and text variation selectors (U+FE0E, U+FE0F) are allowed once, directly after a visible character. A known cost: the Mongolian variation selectors and two Khmer vowel signs are in the refused family, so a room name in those scripts that needs them is refused.
- *Order* is a stored position per room. Adding, removing and reordering first take an advisory lock for that household, held for the transaction (`pg_advisory_xact_lock`), waiting at most 2 seconds for it (`lock_timeout` is set for that one call and put back right after, so no later statement is under it; past that the answer is 503 `unavailable` and a Warn is logged); the count for the 100-room ceiling and the next position are read under it. Removing a room then also takes the household's tasks lock, before the room's row (see [[scheduling#Tasks and occurrences]], Locks); past 2 seconds it answers 503 `unavailable` too. Renaming uses the row lock from its update and skips the rooms advisory lock. The database enforces unique positions among current rooms. Removing a room leaves a gap in the positions, which is harmless: only the order matters, and the next reorder closes it.
- *Reordering* (`PUT /api/v1/room-order`) takes the complete list of room ids and is refused with 409 `rooms_changed` unless it is exactly the household's current set, so a browser working from an old list refetches instead of overwriting. The address is not `/rooms/order` because `mcpgen` refuses a fixed path that a templated sibling (`/rooms/{roomId}`) could shadow.
- Other refusals: 422 `invalid_name`, 409 `too_many_rooms`, 404 `room_not_found` (the same answer for an unknown id and another household's id). Every change publishes `rooms.changed` (see [[live-updates#Real-time events]]). Room writes are limited per member (`rooms.write-rate-per-minute`, default 60, `rooms.write-burst`, default 20; 429 with `Retry-After`), kept in each instance's memory like the schedule preview's limit. A request from another site carries no session, since the cookie reader ignores it, so these operations answer it 401 `not_signed_in`.

```mermaid
sequenceDiagram
    participant A as Member A
    participant S as Rooms service
    participant DB as PostgreSQL
    participant H as Hub
    A->>S: reorder, with the full list of ids
    S->>DB: take the household's lock
    S->>DB: compare the list with the current rooms
    alt same set
        S->>DB: write the positions, commit
        S->>H: publish rooms.changed (a bare signal), audience: the household
    else a room was added or removed meanwhile
        S-->>A: 409 rooms_changed
    end
```

### Sessions

A session is a random 32-byte value; only its SHA-256 is stored. It lasts 30 days after its last use (`last_used_at` is written at most about once an hour), and never more than 90 days after it started: see [[#How long a session lasts, and how many]]. Signing in or confirming a new household issues a new one. Signing out deletes that one. The web cookie is `__Host-homeganizr_session` with HttpOnly, SameSite=Lax, Path=/ and Secure. When `session.cookie-secure` is turned off, which only the development tasks do, it is `homeganizr_session` without Secure. The reader accepts only the name that matches the setting. The cookie reader ignores the cookie on a state-changing request from another site, so a request that needs a session receives 401 `not_signed_in`. Sign-in, signup, confirmation, sign-out and the WebSocket handshake refuse cross-origin requests with 403 `cross_origin`. Expired sessions and stale counters are swept on a timer (`sweep.interval`, default 1h), at start-up and then at each interval, each table in its own transactions. Both counter tables are deleted in batches of 1000 that skip rows a sign-in or a creation holds, so the sweep never waits on them. Expired sessions are deleted in one statement that skips, in the same way, the sessions another transaction holds; those go at a later sweep. A Warn is logged at start-up when the cookie is insecure.

### How long a session lasts, and how many

The member-facing rules are in [[product#Joining and signing in]] ("Staying signed in") and [[product#Devices]]. Orchestrator's decisions, 2026-12-13, taken while the owner was away, for the owner to confirm.

**Two ends, the earlier one wins.**

| End | Length | Pushed back by use? |
|---|---|---|
| Unused | 30 days after the last use | Yes, at each renewal (about once an hour of use) |
| Absolute | 90 days after the session started | Never |

- **The start is when the password, or an emailed link, was last given** on that device: `sessions.created_at`, which nothing updates. Renewal extends the same row and never issues a new one, so a renewed session keeps its start.
- **Enforced where a session is read, not only where it is written.** `expires_at` is never set past the absolute end, at creation and at each renewal by this version (an instance of the previous version, during a rolling deploy, still renews without that limit; the lookup below is what holds such a session to it). The lookup that authenticates a request or a socket also refuses, and deletes, a session whose start is more than 90 days old whatever its `expires_at` says. A session that existed before this rule is therefore held to it from its next use, with no migration.
- **In the code.** The renewal query clamps the new `expires_at` to the row's own `created_at` plus the absolute length, so no caller can write past it. The "Signed in" of the device list takes the absolute end into account as well. The sweep is unchanged and goes by `expires_at` alone: a session past its absolute end that nobody presents again is deleted when its `expires_at` passes, at most 30 days later, and is refused at any use before that. The length has one source, the Go constant, passed to SQL as a parameter; a test fails if SQL writes it as a literal. The session cookie is kept for the lesser of 30 days and what is left of the 90.
- **No constraint on the table.** A `CHECK` was decided against: during a rolling deploy an instance of the previous version still writes a far `expires_at` on an old session, and would fail on it. The lookup refuses such a session anyway.
- **Neither length is a setting.** Both are constants (`SessionLifetime`, `SessionMaxLife`), as the 30 days always were: a self-hoster has nothing to configure (decision). 90 days matches how long a device is remembered ([[#Remembered devices]]).
- **Existing sessions count from when they started**, like new ones. One already older than 90 days ends at its next use. No statement rewrites the `sessions` table for this.
- **An open socket does not keep a session alive.** The timed check of [[live-updates#Session checks]] goes through the same lookup and renews nothing: a window left open is sent `session.ended` within one check interval of either end.
- **The one operation that replaces a session without a password**, [[#Signing out everywhere else]], gives the new session the start of the one it replaces. No sequence of requests made with a session cookie yields a session that outlives the 90 days of the sign-in it came from.
- **After the absolute end** the device is still remembered (its own 90 days count from its last use), so the member signs in again there on the remembered path, outside every wait.

**How many.** There is no session counter. A member's live sessions are bounded by three rules that already hold ([[#Remembered devices]]): every operation that starts a session attaches a device, a device has at most one session (the unique index on `sessions.device_id`), and a member has at most 10 current devices, counted under the member's row lock when a session starts. Adding a second limit beside these was decided against. The exceptions are the two under "Existing sessions" in [[#Remembered devices]], which last until the member's next sign-in. [[#Agent tokens]] are not sessions and are counted on their own.

### Remembered devices

The member-facing rules are in [[product#Devices]]. A remembered device answers one problem: the waits of [[#Sign-in and creation limits]] are keyed on things a stranger can spend (an email, a network address), so a stranger could hold a member up. A device that has already signed in holds a secret the stranger does not have, and its tries are counted on that secret instead. Orchestrator's decisions, 2026-12-13, for the owner to confirm.

**The marker.** Every operation that creates a session (sign-in, household confirmation, joining by invite, choosing a new password) also creates or renews a device and hands the browser a marker: a random 32-byte value, of which only the SHA-256 is stored, unique across the deployment. A marker is never a credential: no operation reads a member from it without the password.

- **The cookie** is `__Host-homeganizr_devices`, HttpOnly, Secure, SameSite=Strict, Path=/, kept 90 days from when it was last written. It is written when a session starts and written again, unchanged, each time the session is renewed (about once an hour of use), so the browser's copy never runs out before the server's 90 days from the last use; `homeganizr_devices` without Secure when `session.cookie-secure` is off, as for the session cookie, and the reader accepts only the name that matches the setting. It is read by sign-in, by the operations that create a session, to keep the other members' markers when they write theirs, and by the session's renewal, which only sends back what it was given.
- **One browser, several members.** The cookie holds up to five markers, one per member who signed in there, the most recent last; a sixth drops the first. A household's shared computer therefore remembers each person. Markers that no longer work (a device removed, a password since reset) stay in the cookie until room is needed: when a sixth marker would not fit, the sign-in that has just succeeded looks up which of the presented markers still belong to a current device of its own household and drops one that does not before it drops the oldest. That look-up runs only after a right password and only when the cookie is full, so a refused request never runs it. A marker of another household cannot be told from a dead one there, so on a browser shared across households it can be the one dropped; that device is then new at its next sign-in. A value that is malformed, too long or holds more than five markers is ignored whole, as if absent.
- **A new value at every sign-in.** A sign-in that succeeds from a remembered device replaces that device's marker, in the row and in the cookie. A copy taken earlier stops working the next time the real device signs in.
- **Never touched on a refusal.** A sign-in that fails writes and clears no marker, whatever was presented. The one `Set-Cookie` a refused request can carry is the renewal of a session it also presented, which sends back the markers it was given, unchanged, whatever email was typed.

**What a marker changes at sign-in.** The sign-in hashes the markers presented and looks for a device among them whose member has the email that was typed, in the identity transaction, through a policy that reads only rows whose hash was presented (the transaction-local setting `app.device_marker_hashes`). Everything else (no cookie, an unknown or forgotten marker, a marker of another member, an email with no account) finds nothing and is the ordinary path, statement for statement: a marker cannot be used to ask whether an email has an account, because the only marker that changes anything is the one that already belongs to that email's member.

```mermaid
flowchart TD
    T[Sign-in: email, password, markers presented] --> D{A current device among the markers<br/>whose member has this email?}
    D -- no --> O[Ordinary path: every wait of the sign-in limits,<br/>counted per email, address, pair and network]
    D -- yes --> P{The device itself waiting?}
    P -- yes --> W[Wait answer]
    P -- no --> H[Password checked, outside the admission caps]
    H -- wrong --> C[Counted on the device only] --> X[401 invalid_credentials]
    H -- right --> S[Device count cleared, marker replaced,<br/>new session for this device]
```

- **The remembered path reads and writes no row of `sign_in_throttles`**, whatever the outcome. The pauses for the email, the pair, the address and the /48 do not apply to it, a wrong try from it adds to none of them, and a right password from it clears none of them. It creates no counter row, so the ceiling of that table cannot refuse it either.
- **Its tries are counted on the device row**, with the ladder of the email-and-address pair (5 wrong tries, then pauses of 1, 2, 4, 8 and 15 minutes; a right password or an hour without a wrong try starts again). The count lives on the row, not in a counter table: it cannot be evicted, and there are no more of them than devices. A try is counted before the password is hashed and under the row's lock, so tries sent together, to one instance or several, cannot exceed the ladder. A try that arrives while the same device already has one being checked on that instance gets the wait answer with a one-second wait and is not counted.
- **Password hashing.** A try from a remembered device is not subject to `passwords.max-per-address` or `passwords.max-waiting` ([[#Passwords]]): someone on the member's own address, or a crowd filling the waiting room, cannot have it refused. It still waits its turn for one of the `passwords.max-concurrent` hashes, and one device has at most one try in flight per instance.
- **The invariant of [[#What is evicted at the ceiling]] becomes:** the guesses against one member's email are `sign-in.email-limit` per window from devices that are not remembered, counted exactly as before, plus the ladder of each of that member's devices, of which there are at most 10. Nothing a stranger does without a marker changes the second term, and a marker is only ever issued after the right password or a link sent to the member's address.

**Storage.** `devices` is household data: `household_id`, row-level security enabled and forced, the household policy, and grants per column and per command. A row holds the member, the marker's hash (`marker_hash`), the browser and system families, when it was created and last used, the device's own try count and pause, and the marks of a removal (`removed_at`, `removed_by`). The table and its functions come with the migration `00021_devices.sql`.

- **Read before the household is known** by one more policy, like sessions, invites and agent tokens: an identity transaction that presents marker hashes can read, and update the try count of, the rows with those hashes and nothing else. A restrictive policy hides the devices of removed members, and removed devices, from the application role. Row-level security cannot limit columns per policy, so a trigger refuses any change outside the try-count columns when no household is set.
- **Never listed across members.** The list and the removal run in the member's household transaction and name the acting member; another member's device id gets the same 404 as an unknown one. Nothing lists devices across households.
- **The label is two closed lists**, a browser family and a system family, worked out by the server from the `User-Agent` at each sign-in. The header itself is not stored, no network address is stored, and the app writes the words ("Firefox on Mac") in the member's language.
- **A session belongs to a device** (`sessions.device_id`). A device has at most one session: signing in again on it replaces the earlier one. Signing out deletes the session and leaves the device.
- **Removing goes through an owner-run function**, `remove_device`, called in the member's household transaction: once a row is marked the restrictive policy hides it from the application role, which PostgreSQL also applies to the row an UPDATE leaves, so the application role could not write the mark itself and has no UPDATE right on those columns. The function, `remove_member` and `reset_member_password` reach the rows through the household policy, which binds the owner like any role.
- **At most 10 current devices per member**, counted in the transaction that creates the session, under the member's row lock (`FOR NO KEY UPDATE`) and once the member's devices are locked too, so a removal under way is never counted. A session start that finds more deletes the ones used longest ago, with their sessions, until 10 remain, never the device signing in. A member can be over 10 only through the two cases under "Existing sessions" below, until their next sign-in; the list shows every current device meanwhile.
- **Lock order:** the member's row, then the member's devices, then their sessions. A session start that displaces several devices locks them in id order; a reset and a member's removal mark all of the member's devices in one statement, under the member's row lock. Every flow that ends sessions of a member first holds that member's row in a mode that makes such flows take turns: a session start, a device's removal and signing out everywhere else `FOR NO KEY UPDATE`, a password reset and a member's removal through their own functions. With the sweep, they all follow the order, as does the check that ends every household transaction of a session ([[#Signing out everywhere else]]), which takes its one lock, on a session, last, so ending a device and its session from two sides cannot deadlock. The device sweep deletes a device's session with it, and can wait a moment on a session another transaction holds.
- **Last use** follows the session's `last_used_at` (written at most about once an hour) and each sign-in.

**What ends a device.**

| Cause | The row | Its session |
|---|---|---|
| The member removes it from the list | Kept, marked with when and by whom; the marker's hash is erased | Deleted; `session.ended` reaches its windows |
| The member signs out everywhere else ([[#Signing out everywhere else]]) | Every device of the member but the one that asked is marked, with when and by whom, and its hash erased, in one statement | All of the member's sessions are deleted, the asking device's included, which gets a new one in the same transaction; `session.ended` reaches every window of the old ones |
| A new password chosen from an emailed link | All the member's devices marked and their hashes erased, in the reset's transaction; the resetting browser gets a new device | All deleted, as before |
| The member is removed from the household | All marked and their hashes erased, in the removal's transaction | All deleted, as before |
| 90 days without use | Deleted by the sweep, on the same timer as expired sessions | Long expired |
| An eleventh device | The one used longest ago is deleted | Deleted |

A removal by the member, signing out everywhere else, a reset and a member's removal follow the [[product#Principles|deletion rule]]: the row stays, marked. Erasing the hash at the same moment means a kept row can never match a marker again. Expiry and the eleventh device are housekeeping, like expired sessions, and delete the row. A device that is marked or past its 90 days never matches at sign-in, whether or not the sweep has run.

**Operations.** None is an MCP tool. All need a signed-in member.

| Operation | Address | Notes |
|---|---|---|
| List my devices | `GET /api/v1/devices` | Id, browser and system family (`browser`, `system`), whether it is this device (`current`), whether it is signed in (`signed_in`), the time of last use (`last_used_at`). Nothing about tries or pauses is in the answer. |
| Remove a device | `DELETE /api/v1/devices/{deviceId}` | 204. 404 `device_not_found`, 409 `current_device` for the device making the request, 429. |
| Sign out everywhere else | `POST /api/v1/devices/sign-out-others` | 204, with a new session cookie and a new devices cookie. 401, 403 `cross_origin`, 429. See [[#Signing out everywhere else]]. |

Every change to a member's devices publishes `devices.changed` to that member only ([[live-updates#Real-time events]]). Log lines carry ids only, never a marker or a `User-Agent`.

#### Signing out everywhere else

The member-facing rules are in [[product#Devices]] ("Signing out everywhere else"). Orchestrator's decisions, 2026-12-13, for the owner to confirm. The operation answers one promise: once it has answered, nothing issued before it acts as the member, the asking browser's own earlier cookies included.

In one household transaction, in the [[#Remembered devices|lock order]] (the member's row, then the member's devices, then their sessions):

Step 2's device locks are taken before step 1's deletions, so the order above holds.

1. **Every session of the member is deleted, selected by member and not by device**, so a session that has no device yet (made by an instance of the previous version during a rolling deploy) goes too.
2. **Every device of the member but the asking one is marked removed**, with when and by whom, and its marker's hash erased, as a removal from the list does: the owner-run function `sign_out_other_devices`, one statement, which first takes all of the member's devices in id order, the asking one included.
3. **The asking device gets a new session and a new marker**, as a sign-in from a remembered device does, except for one thing: the new session takes the **start** of the one it replaces, so the absolute end of [[#How long a session lasts, and how many]] does not move. An asking session that has no device yet is given one here, and a device that had no marker gets its first: from then on it is remembered. The device's count of wrong password tries and its pause are left exactly as they were: a session replaced without a password proves nothing about the password ([[#The password, asked again]]).

The member's row is held as a sign-in holds it (`FOR NO KEY UPDATE`), and as a single device's removal now does too. A sign-in of the same member arriving at the same moment therefore waits: it either committed before, and its session is ended with the others, or starts after, and stays. If the asking session was itself ended in the meantime, nothing changes and the answer is 401.

```mermaid
sequenceDiagram
    participant A as This browser
    participant S as Server
    participant B as Every other window of the member
    A->>S: POST /api/v1/devices/sign-out-others (session cookie, same origin)
    Note over S: one transaction: all sessions deleted, other devices marked and their hashes erased, new session and marker for this device
    S-->>A: 204, new session cookie, new devices cookie
    S-->>B: session.ended, then the socket is closed
    Note over B: other devices: sign-in. Other windows of this browser: still signed in, they reconnect
    S-->>A: devices.changed
```

- **Sockets.** `session.ended` is published to every session that was deleted, the asking device's old one included, and their sockets are closed. It goes out after the commit and after the answer, with its new cookies, has been written to the asking browser (the `afterwrite` package holds work until then), so that browser has the best chance of holding the new cookie before its windows are told. The sessions are already gone from the commit on; the publish only tells open windows. A window on another device asks who it is signed in as, is answered `not_signed_in` and shows sign-in. A window of the asking browser gets the same message, finds the same member through the new cookie and reconnects ([[live-updates#Session checks]]).
- **A request already on its way with an old cookie** cannot finish after the commit. A request is authenticated when it arrives, which can be well before its work is done (a slow body, a wait on a lock). So every household transaction opened for a session ends with a check of that session, as the last statement before the commit (in the household transactor, `endsWithSessionCheck`): if the session is gone or past either end, the transaction rolls back and the answer is 401 `not_signed_in`. A transaction that wrote or locked anything takes the session's row `FOR KEY SHARE`, which a deletion conflicts with: the request either committed before the sign-out, or changes and returns nothing. A transaction that only read makes a plain check, since a lock cannot be taken in a read-only transaction and its answer is sent after the commit anyway. This holds for every way a session ends (sign-out, a device removed, a new password, a member removed), not only this one. The check comes last so that it follows the lock order above, sessions after devices, and it is the only lock it takes. Calls made with an [[#Agent tokens|agent token]] have no session and are not checked this way. The operations that end or replace the asking session themselves (sign-out, this one), the session lookup's own bookkeeping and the step that records the outcome of a password try ([[#The password, asked again]]) leave the check out. It cannot deadlock: it takes its lock last and holds nothing a session-ending flow still needs, and those flows take turns per member. Should PostgreSQL ever report a deadlock anyway, the transaction is rolled back, nothing is written, and the answer is the ordinary 500, safe to retry.
- **Who may ask.** The member, for themselves only: the operation takes no member or device id, and reads both from the session. It is a `POST` that sets cookies, so it is refused from another origin with 403 `cross_origin` like sign-in and sign-out, and a `GET` on the address is answered 405.
- **How often.** It shares the per-member limit of device removal.
- **Not touched:** the password, [[#Agent tokens]], and the sign-in counters. The forgotten devices meet the ordinary [[#Sign-in and creation limits]] at their next sign-in.

**What signing out everywhere else leaves.** Whoever holds a live session of a member can ask for this, as they can remove each device: it needs no password. They sign the member out and keep the one session, which still ends at the absolute end of the sign-in it was copied from. Like a copied marker, a copied session can also spend that device's tries at the password and so keep the device itself waiting at sign-in; the member's other ways in are unchanged. The member's way back is their password, or a link by email, whose new password ends every session and device ([[#Password reset]]). What such a session cannot do is make itself last: see [[#The password, asked again]].

#### The password, asked again

The member-facing rules are in [[product#Devices]] ("The password, asked again"). Orchestrator's decision after the security review, 2026-12-13, for the owner to confirm. A session ends; two operations create access that does not end with it, so both require the acting member's current password in the request body: creating an agent token (`createAgentToken`, [[#Agent tokens]]) and inviting a member (`createInvite`, [[#Members and invites]]). Sending an invite again does not.

- **One check for both**, `AccountService.ConfirmPassword`, made before anything is created or sent.
- **Wrong tries are counted on the session's device row**, by the code of the remembered sign-in path and on the same columns: one ladder for the device, whether a try was made at sign-in or here. A try is counted before the password is hashed and under the row's lock. A session that has no device yet is given one first, as renewal does.
- **Only a right password clears the count and the pause**, at sign-in or here, besides the ladder's own hour without a wrong try. Nothing a session cookie can do alone touches them: signing out everywhere else keeps them through the new session, a device cannot remove itself, and a session cannot get a second device or shed its own without the password. So whoever holds a copied session has that one device's ladder against the password (about a dozen tries in the first hour, then four an hour; about seven an hour at most by pausing for an hour between rounds, which is the ladder's own reset) and no other way to start it again. The larger bound on guesses against a member's password stays the one of the ordinary sign-in, per email ([[#What is evicted at the ceiling]]).
- **No way round the count.** The check refuses to run at all if it has nowhere to count.
- **Hashing** uses the shared queue with the admission of a remembered device ([[#Passwords]]); one device has one try in flight, so a second request sent at the same moment is asked to wait a second.
- **Answers.** 422 `wrong_password` on the field `/password`; 429 `too_many_attempts` with `Retry-After` while the device waits; 400 `invalid_request` for a missing, empty or over-long value (1 to 256 characters). None of them is 401: a wrong password never signs the member out.
- **Not reachable by an agent.** Both operations are reserved for the app, and a token is honoured on the agent endpoint only.
- **With the final check above**, a request made with a session that has since ended creates nothing even with the right password.

**What remains, stated plainly.**

- **A stolen marker.** Reading the cookie takes access to the device or its browser profile, where the session cookie usually sits beside it. With the marker alone, a thief gets the device's ladder of tries against that member (about a dozen in the first hour, then four an hour), can keep the device itself waiting, and can confirm a guess at which email the marker belongs to, since the remembered path answers differently from the ordinary one when that email is paused. They get no session and no way round the password. The next sign-in of the real device replaces the marker, and a password reset or removing the device ends it.
- **Existing sessions.** A session that existed before this table was given a device with no marker by the migration (two set-based statements, run while `sessions` is locked: about 5 s for 300,000 sessions), so it is listed. A session created during a rolling deploy by an instance of the previous version has no device; it is given one, without a marker, the next time it is renewed, by the owner-run function `adopt_session_device`, and is then listed, removable and counted. Either can leave a member with more than 10 devices until their next sign-in. Such a device is remembered from its next sign-in, which makes a new device. The old line stays until its session has run out and 90 days have passed, or until the member removes it.
- **A browser that keeps no cookie** is never remembered and has the ordinary limits.

### Passwords

Passwords use Argon2id, with its parameters stored alongside the hash. The shared queue covers sign-in, household creation and confirmation, invite acceptance and [[#Password reset|choosing a new password]]. At most `passwords.max-concurrent` (default 4) hashes run at once. Sign-in with an unknown email costs the same time as a wrong password and leaves the same rows. Waiting for a turn to hash is bounded: admission allows the active limit plus `passwords.max-waiting` (64) slots, with `passwords.max-per-address` (3) waiting or in flight per network address. A request over either limit receives 429 immediately. A sign-in refused by the hashing queue is given back on the email-and-address pair and the per-email count. Its address and IPv6 /48 counts remain. Signup can also have charged its network counters before reaching the queue. (When many refused tries for one email arrive at the same instant, a pause can still start before they are given back.) The Warn names which cap refused and is written at most once a minute per cap, with a count. A sign-in that still waits too long is answered with the standard timeout and logged at Warn.

**A try that was never compared is given back.** A sign-in that waits too long for its turn was never compared with the password, so its try is given back like a try the queue refused: on the email-and-address pair and the per-email count, while its address and IPv6 /48 counts remain. The same holds for any other error from the password check (a client that left during the wait, a stored hash that cannot be read). The check returns an error only before the hash is computed, never after a comparison. So a try is either compared with the password and counted, or not compared and given back, and no error gives a free guess.

- **What a flood can and cannot do.** Someone who causes such waits with many sign-ins keeps every one of them counted on their own address and network, which pause. On the member's email the tries are counted while they wait, so a pause can still start during the flood and stay after the tries are given back, as for refused tries above; the same number of real wrong guesses does the same at the same cost. A [[product#Devices|remembered device]] does not meet the pause of the email. Its own try still waits for a hashing slot like any other, and is given back on its device row when that wait ends without a comparison.
- **No account, same statements.** An email with no account is treated by the same statements, so the answer, the rows and the log do not tell the two apart.
- **On the device row.** On a remembered device, and when [[#The password, asked again|the password is asked again]], the try counted on the device row is given back in the same case.
- **A household confirmation.** A confirmation whose password check ends with such an error is given back on the link's own count of tries, and stays counted on the address and the network.
- **A give-back takes back only its own try.** It lowers a count by one only while the row still holds the count the try was added to. A count that started again since (the window ended, a right password cleared it, or the row was swept or evicted and made again) holds only other tries and is left as it is. A count never goes below zero, and a pause that other tries earned stays. So tries that race for one email cannot bring a count below what the others counted, and the count of compared guesses stays exact.
- **Bounded, whoever is still there.** Every give-back runs for at most 5 seconds whether or not the client is still connected. If it fails, the try stays counted. After an error from the password check, a Warn is logged ("sign-in try not given back", "password try not given back" or "confirmation try not given back") and the answer is the one of the check. After a refusal by the queue, the failure is the answer instead, as for any failed request.

### The stored form of an email

One function, `StoredEmail` in `backend/internal/service/email.go`, turns the text of a request into the form that is stored and compared, or answers that the text is not an email. Every path that takes an email from a request uses only its output: household creation, sign-in and its remembered-device lookup, invites, password reset, and every counter key. What a member sees of this is in [[product#One address, however it is encoded]]. Orchestrator's decisions, 2026-12-13, taken for the owner.

```mermaid
flowchart LR
    Typed[Text of the request] --> Refuse{Invisible character?}
    Refuse -- yes --> Invalid[invalid_email]
    Refuse -- no --> Fold[Width forms, lower-case and NFC, until stable]
    Fold --> Domain{Domain non-ASCII or xn--?}
    Domain -- yes --> Idna[IDNA lookup rules, Unicode spelling]
    Domain -- no --> Check[Shape, length, valid address]
    Idna --> Check
    Check -- fails --> Invalid
    Check -- passes --> Stored[Stored form]
```

- **The fold.** The text is trimmed. Then full-width and half-width forms become their ordinary forms (the width mapping of PRECIS, RFC 8264), the part before the `@` is lower-cased, and the text is put in Unicode's composed form (NFC), repeated until it no longer changes, so the function gives the same result when applied to its own output. NFC joins composed and decomposed accents, and it is the form mail providers are told to use (RFC 6530).
- **Mail goes where it went.** The rule behind every choice here: mail goes to the mailbox it went to before, except for a width form, for two texts that NFC says are the same text, and for two domains that the IDNA rules say are the same domain. Anything stronger can send one person's reset link to another person, so nothing stronger is applied (decided after the security reviews):
  - *No compatibility folding (NFKC).* It would join thousands of letters that NFC keeps apart, such as a ligature `ﬁ` with `fi`, the long `ſ` with `s`, or two spellings of a Thai vowel. A provider that follows NFC can give those to two people. They are neither folded nor refused: they stay the different addresses they always were.
  - *No case rule beyond lower-casing.* The Greek final sigma `ς` and `σ`, the dotless `ı` and `i`, and `ß` and `ss` stay different, in the local part and in the domain; `αλς.example` and `αλσ.example` are two domains. The cost is that an address with a final sigma typed in capitals is another address than the one typed in small letters.
  - The one known exception is a capital dotted `İ` typed in a domain, which now follows the IDNA rules.
- **The domain.** A domain that is plain ASCII after the width mapping, with no `xn--` label, is lower-cased and keeps the rules it always had. Any other domain goes through the IDNA lookup rules, applied to the domain as it was typed and with nothing after them, and is stored in its Unicode spelling, so `bücher.de` and `xn--bcher-kva.de` are one domain. A domain those rules refuse, such as an `xn--` label that does not decode, is not an email. Mail is sent to the ASCII spelling of the domain, so a relay does not need SMTPUTF8 for it.
- **Validation is on the stored form.** The fold can turn a full-width `＠` or `．` into the real one and can make the text longer, so the shape, the length limit and the address check run after it.
- **Refused, never removed.** Control and format characters, default-ignorable code points (zero-width characters, the soft hyphen, variation selectors), the Hangul fillers and code points that Go's Unicode tables do not assign are refused before and after the fold. A refused email is answered with `invalid_email`. At sign-in that is a 422 for any text with no stored form, counted on the network address, since there is no address to count on.
- **Not folded.** Dots, plus tags, look-alike letters of different alphabets and the letters named above stay different addresses, for the reason in the product specification. For [[#Members and invites|the mailbox counters]] only, the plus tag is cut and letters that differ only by Unicode simple case folding count as one, so `ΝΙΚΟΣ@…`, `νικος@…` and `νικοσ@…` share the limits on mail of one mailbox.
- **Go is the authority.** The database does not compute the form. Live credentials, waiting invites and pending confirmations carry checks that the email is NFC-normalised and has no `xn--` domain label, next to the older lower-case check. That is the scope of the unique indexes: a retired credential or a withdrawn invite is compared with nothing, so it passes. The checks catch a path that forgot the function. They need the UTF-8 database that [[deployment]] asks for.
- **Nothing depends on membership.** The function reads only its input and runs before any database work. The statements that follow are the same for an address with an account and one without.

**Rows that existed before.** One Go migration locks the three tables, rewrites them with the same function and adds the checks, in a single transaction, so no row in an old form can be written between the rewrite and the checks. Going down drops the checks only. The migration calls the function as it is today on purpose; a test pins the stored form of a fixed list of addresses, and a change to any of them needs a new migration for the stored rows.

**No row stops the migration** (decided after the security review). Every kind of row can be created by a person: an invite needs no mailbox, and a live credential needs only a mailbox on a mail server the person runs. A migration that stopped for a row would let one person block the upgrade of every household. It stops only when the database is not UTF-8, which is the operator's to fix ([[deployment#Database users]]).

| What the migration finds | What it does |
|---|---|
| Live credentials that get the same stored form | One gets the form: the one already written that way, otherwise the oldest. Each other keeps its row and its old email, and is logged. |
| A live credential whose email the new rules refuse | Keeps its row and its email, and is logged. |
| Two waiting invites of one household that get the same form | Keeps the most recently sent and withdraws the others. |
| A waiting invite whose email the new rules refuse | Withdraws it. It keeps its email. |
| A retired credential or a withdrawn invite | Rewrites it when it has a stored form, and leaves it alone when it has none. |
| A pending confirmation whose email the new rules refuse | Deletes it. The person asks again. |
| Pending confirmations that get the same form | Keeps them all, as that table always allowed several requests for one address. |

A credential that keeps an old email can no longer be reached: whatever is typed becomes a stored form, and its email is not one. Its member cannot sign in or ask for a new password until the operator gives them an address ([[deployment#Members the email migration could not move]]); the owner can still remove them. This costs the member who had such an address, who is either the same person as the winner of a collision (both mailboxes answered a link, and they are one mailbox to any provider that follows the standards) or someone whose address the app no longer accepts. Nobody gains an account: no row changes owner, and the stored form of an address reaches the same mailbox as the address did ("Mail goes where it went", above). The checks on `credentials` and `invites` are added `NOT VALID`, so that these rows, and a waiting invite of a household that a hand edit left without an owner, can stay while every new or changed email is checked. A reset link sent to such a member before the upgrade is deleted by the migration, since its password update would fail on the check. Each such credential gets one warning in the migration log, with the member's id, the reason and the id of the member who kept the form, and never an email.

The hashed counter keys in `sign_in_throttles` and `rate_limits` cannot be rewritten: for a spelling whose form changed, the counters start again once at the upgrade, and the old rows age out.

### Sign-in and creation limits

Wrong sign-in tries and household confirmation requests are counted in PostgreSQL, under hashed keys, so they hold across several instances. Wrong tries are counted per email and network address together (an IPv6 address counts as its /64), per address, and per email across all addresses (`sign-in.email-limit`, default 50, per `sign-in.email-window`, default 1h); A whole IPv6 /48 is also counted together (`sign-in.network-limit`, default 200 wrong tries an hour). Requests for a household confirmation email are limited per address (an IPv6 address counts as its /64) and per /48 (`households.creation-network-limit`, default 50 per `households.creation-window`). `sign-in.email-window` is at most 1h, the time a sign-in counter lives, and `sweep.interval` at least 1m. [[product|The product specification]] gives the behaviour. Each counter table has a ceiling (`counters.max-rows`, default 1,000,000). `sign_in_throttles` has one for the whole table. In `rate_limits` the ceiling applies to each flow on its own ([[#The ceiling of each flow]]), so a flood through one endpoint cannot hold up another. At the ceiling, a request that needs a new row is not refused: room is made first by evicting rows, and the rows that protect a member's sign-in are never evicted while they count something ([[#What is evicted at the ceiling]]). So a sign-in from a new address or for a new email is answered normally while the table is full, and the wrong tries for a member's email are still counted exactly. Only when no room can be made is the request refused with the wait answer, before the password is checked, announcing the time left until the next sweep (between 1 second and `sweep.interval`). A Warn is logged at most once per sweep interval while a table is at its ceiling. The ceiling can be overshot by a few rows per request in flight and by what other instances add between counts (rows are counted in the database at most every 10 s). The schedule preview's limit per member (`preview.rate-per-minute`, `preview.burst`) is kept in each instance's memory; a preview given a task counts against it like any other, a 404 included. The client's address is the connection's address unless `http.trusted-proxies` lists proxies whose forwarded header may be believed (default: none).

### The ceiling of each flow

Every row of `rate_limits` names the flow it counts for, in its `namespace` column. A request that needs a new row makes room, by evicting rows of its own flow, only when its own flow holds `counters.max-rows` rows; the rows of the other flows never count against it and are never evicted for it ([[#What is evicted at the ceiling]]). A flood of failed agent tokens therefore turns over its own flow and leaves household creation, joining and password reset untouched.

| Flow (`namespace`) | Rows it holds | Protected rows | New rows an hour from one IPv6 /48 | From one IPv4 address |
|---|---|---|---|---|
| `request_household_confirmation` | address, /48, recipient | none | 101 | 6 |
| `confirm_household` | address, /48, live token | the live token's | 201, or 401 with a live confirmation link for each try | 1, or 21 with live links |
| `invites` | household by the hour, household by the day, household and mailbox, mailbox, and one row for the whole deployment | the household's hour and day rows, its row for each mailbox invited, and the deployment's row | none: only a signed-in member adds them, about 42 an hour for a household that sends its 20 messages, and up to about 210 when its invites are refused after being counted, since a refused invite gives the counts back | none |
| `accept_invite` | address, /48, live token | the live token's | 201 | 1 |
| `password_reset_request` | address, /48, recipient by the minute and by the hour | none | 151 | 11 |
| `password_reset` | address, /48, live token | the live token's | 201 | 1 |
| `agent_tokens` | address, /48 | none | 201 | 1 |

```mermaid
flowchart LR
    R[Request needs a new counter row] --> Q{Its own flow at counters.max-rows?}
    Q -- no --> C[Row created in the flow's namespace]
    Q -- yes --> E[Evict unprotected rows of this flow]
    E -- room made --> C
    E -- no room could be made --> W[Wait answer, or mail not sent]
    O[Rows of the other flows] -. never counted, never evicted here .-> Q
```

- The ceiling is the configured value for each flow, not a share of it (owner's decision, 2026-12-13): with a share, one endpoint alone would have been cheaper to block than the whole table was before. The table as a whole can therefore hold up to seven times `counters.max-rows`, about 1.4 GB at the default, when every flow is full at once. Protected rows count toward the ceiling like the others.
- The rows are counted per flow by the database at most every 10 s, in one grouped count; between counts each instance adds the rows it created. The Warn that a ceiling is reached names the flow (`namespace`) and is written at most once per sweep interval per flow.
- The application role cannot change a row's namespace: its UPDATE grant covers `window_start` and `hits` only. Rows written before the column existed have an empty namespace and count against no flow. One still in use keeps the empty namespace until its key has been quiet for a window; the others are swept, which can take up to about two sweep intervals. There are no more of them than the table held at the upgrade. The column keeps its empty default so that an instance still running the previous version can write during a rolling deploy.
- Filling a flow no longer holds up its endpoint: about 5,000 /48s still bring a flow that adds 201 rows to its ceiling within the hour, but from there each new row replaces an old one. What that costs, and what it cannot touch, is in [[#What is evicted at the ceiling]].

### What is evicted at the ceiling

A flood of cheap rows from many addresses used to fill a counter table, after which anyone with no row yet (a member on a new network or device) was refused until the sweep. Now a full table makes room. The hard part is what may be thrown away: a count or a pause that protects a member must never be, or eviction would hand out fresh password guesses.

**The invariant** (stated in the same words at the top of `backend/internal/service/ceiling.go`):

1. A row is **protected** when its key names something that exists in the database and that the row guards: in `sign_in_throttles`, the per-email row of a member's email (an email that has an account); in `rate_limits`, a household's invite mail rows, the one row that counts the whole deployment's invite mail, and the row of a live link (a pending confirmation, an invite or a password reset token). A protected row is **never evicted while it counts something**. In `rate_limits`, one whose window is over counts nothing (the next hit starts it again at 1) and goes like any other; in `sign_in_throttles` only the sweep removes them, once stale, as before. They count against the ceiling and need room like any other row, so a request does the same work and leaves the same count whether or not its rows are protected. They are bounded by what the database already holds.
2. Every other row is **unprotected**: an address, a network (/48), an email-and-address pair, an email with no account, a mail recipient (a member or not). When a request needs a new row and its table (in `rate_limits`, its flow) is at the ceiling, as many unprotected rows of that table or flow are evicted as the request creates, never one of the request's own:
   - in `sign_in_throttles`, first the rows that have not paused, oldest first, which takes those that count nothing any more before the live counts; then the rows that have paused, a pause that is over before a live one, and the live pause that ends soonest last. A row that has paused is kept longer than one that never did, because it carries how long the next pause will be;
   - in `rate_limits`, first the rows whose window is over, protected or not, then the live unprotected counts by when their window started, oldest first.
3. If room cannot be made (everything evictable is held by other requests at that instant, or the eviction fails or runs out of time), the request is refused with the wait answer as before, or its mail is not sent, the same way for a member's email and for any other. A count of the rows that fails is an error, as before, and nothing is let through.

```mermaid
flowchart TD
    N[A request needs a new row<br/>and the table or flow is at its ceiling] --> S{A row that counts nothing<br/>and has not paused?}
    S -- yes --> X[Evict it]
    S -- no --> L{A live count that has not paused?}
    L -- yes, the oldest --> X
    L -- no --> Q{A pause that is over?}
    Q -- yes --> X
    Q -- no --> P{A live pause?}
    P -- yes, the one ending soonest --> X
    P -- no, or all held --> R[Refuse with the wait answer]
    X --> G[Create the row and count the request]
    M[Protected rows: a member's sign-in email,<br/>a household's invite mail, a live link] -. never evicted while they count .-> S
```

What follows from it:

- **A member can always sign in from a new address.** The rows the try needs are made by evicting others, and a flood cannot fill the table with rows that may not be evicted: those are no more than the members, households and live links there are.
- **The guesses against one member's email are counted exactly**, whatever the number of addresses and whatever the flood: `sign-in.email-limit` wrong tries, then the pauses. That row is protected, so nobody can evict it, neither to reset their own budget nor to lift a pause. The same holds for the invite mail a household can send and for the tries against one live link.
- **A paused address, network or pair stays paused** while any unprotected row that is not a live pause remains. A million pauses live at once would need about as many distinct addresses within fifteen minutes, the longest pause, because one address can keep only a handful of pauses alive.
- **A mail cooldown is the last live count to go.** Live counts leave oldest first, by when their window started, so a one-minute cooldown for a recipient outlives every older address count. It can be evicted early only when its flow takes a ceiling's worth of new counters within that minute.
- **Known and unknown emails get the same statements, the same answer and the same count afterwards.** The sign-in looks the account up before it creates the rows, for every email, and evicts as many rows as it creates, protected or not, so the next request finds the table equally full either way. Asking for a password reset protects nothing by membership and looks nobody up: its rows are the same for every email, as before.

How it is done:

- `sign_in_throttles.protected` and `rate_limits.protected` mark the rows; both tables are counted whole. The sign-in writes the flag on the per-email row at every counted try, so a row made before the account existed, or by an instance on the previous version, is protected from the next try on. In `rate_limits` the flag is written when the row is created and the application role cannot change it afterwards.
- `rate_limits.ends_at` says when a row's window ends, so the rows that count nothing can be found without knowing each flow's window. A row written by the previous version has none and is never evicted; the sweep takes it.
- **The sweep removes a row when its own window is over** (`ends_at` has passed), whatever the length of that window. A household's day row therefore lives its 24 hours, and no row of another flow stays longer than it did when every window was an hour at most. It works one flow at a time: it lists the flows from the index on `(namespace, ends_at)`, then deletes each flow's finished rows from the head of that index, oldest end first, in batches of 1,000 that pass over rows a request holds. Each batch is a transaction of its own, so its row locks are released before the next one, and a flow is left as soon as a batch comes back short. The sweep therefore never reads the whole table, and a request that needs a row the sweep is deleting waits for one batch at most. A row with no `ends_at`, written before that column existed, goes by the earlier rule (it started more than an hour ago) in a statement of its own. No index serves that one, so it runs at each sweep during an instance's first three hours (and first three sweeps), which is when an upgrade leaves such rows, and then once a day. It runs after everything else in the sweep, and a failure of it is logged at Warn and stops nothing.
- Eviction is at most two statements, each reading the head of a partial index (per flow in `rate_limits`; the rows that count nothing first, then unprotected rows only). Together they take the rows the request needs plus at most four more when the count is over the ceiling, and pass over any row another request holds (`SKIP LOCKED`). The work is bounded by that number and by a short time limit of its own: an eviction that runs out of time counts as no room made. It runs in its own transaction, committed before the request locks any of its own rows, so it waits for nobody and cannot deadlock with a request that shares a key. The indexes are built without locking the table (`CREATE INDEX CONCURRENTLY`, in a migration of their own).
- A request that a pause or an exhausted counter will refuse anyway evicts nothing.
- The tables have no row-level security and the application role already deleted from them in the sweep; eviction needs no new role, function or setting.

What remains, stated plainly:

- **An address's own count can be forgotten early.** Once a table or flow has taken a ceiling's worth of newer rows, the oldest unprotected counts are gone, so an address, a network or a pair gets its tries back before its hour is over. That needs the same means as filling the table did (about 5,000 /48s or 24,000 IPv4 addresses an hour for sign-in). What it buys is tries spread over many members, each still bound by the member's own protected count, or more requests to a flow. Before, the same flood locked every new device out.
- **Household confirmation mail, sent to an address nobody has confirmed,** is then bounded by the request rate rather than by the limits per address. The cooldown per recipient still holds. Rate limiting in front of the app is the answer to that volume ([[deployment]]). Invite mail is not in that position: its counters for a household and for the deployment are protected, so the bound in [[#Members and invites]] holds through a turnover; only its cooldown per mailbox, which is unprotected, can be forgotten early.
- **At sign-in, an email with no account can be told from a member's by someone holding the table at its ceiling.** The row for an email with no account can be evicted, a member's cannot. After a turnover of the table, a try for a member's email finds its row and creates one row fewer than a try for another email, so it evicts one fewer, or, when the attacker has kept their own address and pair rows alive, runs no eviction at all: a difference of about a millisecond, behind the time the password hash takes, that a patient attacker can time. Without timing, about fifty wrong tries and a turnover show it too: the member's email is paused and the other is not. Keeping every email's row for good would let a flood of invented emails fill the table with rows that cannot be evicted, and treating a member's email like the others would give up the exact count of guesses; the exact count was chosen (orchestrator's decision, 2026-12-13, for the owner to confirm).
- **A member's password reset mail limit is an ordinary count.** Protecting it by membership would show who is a member to anyone timing two requests, so it is not protected (orchestrator's decision, 2026-12-13, on the security review's recommendation, for the owner to confirm). During a flood that turns the reset flow over within the hour, a member can be sent more than `password-resets.recipient-limit` messages an hour; the one-minute cooldown is the last count to go.
- **If a table or flow held only protected rows that still count**, nothing could be evicted and requests would be refused. What that takes, with the default of a million rows:
  - `sign_in_throttles`: a million members with a wrong try each within the hour;
  - `invites`: live rows only. A household that had a message counted holds one day row for 24 hours, one hour row for an hour and one row for a minute per mailbox it wrote to; the deployment's row is one for everyone. The mail that is really sent leaves few of them: the [[#Members and invites|deployment's limit]] lets through 100 messages an hour, so at most about 2,500 day rows a day come from sent mail. The others come from requests that are counted and then refused, which give their counts back but leave their rows. Holding the flow for a whole day that way takes about a million households of the attacker's own, each with a request in that day. A burst is cheaper: a household whose invites are refused after being counted can leave about 210 rows in an hour, so about 5,000 households asking together can fill the flow for about a minute in each hour. The request rate that takes already holds up every message in the shared mail queue, so it is noted here as a hardening idea and not fixed. The day row does not make the burst cheaper: it is one more row per household, against about 210;
  - `accept_invite` and `password_reset`: a live link each, so about 800,000 mails delivered an hour, plus the addresses to try them from;
  - `confirm_household`: about 185 tries a second that each pass the password hashing queue, more than one instance hashes at the default setting.
  Raise `counters.max-rows` well before a deployment is that size.
- **Eviction relies on PostgreSQL clearing deleted rows.** While something holds an old snapshot open (a long transaction, a backup taken with `pg_dump`), the rows evicted since stay in the indexes and each eviction has more to step over. If that lasts through a flood, evictions start to run out of time and requests that need a new row are refused again until the snapshot is released. Nobody outside can cause the first half of that.
- For about two sweep intervals after the upgrade, rows written by the previous version cannot be evicted from `rate_limits`, and a member's sign-in row is protected only from the next wrong try. A flow that is already full of such rows refuses as it did before, until the sweep has removed them.

### Identity carriers

The web app carries its session in a cookie. The [[mcp#Member access|MCP carrier]] is a personal access token in a header, read at `/mcp` only ([[#Agent tokens]]). Native apps can later add a carrier of their own. One step, the authenticator, turns a request into "this member of this household" and places it in the context; each carrier (the session cookie, the agent token's header; a header for apps later) is a small reader in front of it. Nothing below that step knows or asks how the member was identified. A session is a record of a signed-in device, not a cookie: nothing about it depends on the browser. Protections that exist only because of cookies, such as those against cross-site requests, belong to the cookie reader and are not required of other carriers.

### Agent tokens

A personal access token ([[product#Agent access]]) is a random value of at least 32 bytes behind the prefix `hgz_`, which lets secret scanners recognise one. Only its SHA-256 is stored, unique across the deployment; the token is looked up by that hash and returned once, by the operation that creates it.

- **Table `agent_tokens`**, with forced row-level security and two policies: the household's, as for every household table, and `agent_tokens_presented_read`, which lets an identity transaction that presents `app.agent_token_hash` read that one row before any tenant is known, as sessions and invites are found. A restrictive policy hides tokens owned by removed members from both kinds of lookup.
- **Revocation keeps the row.** Revoking sets `revoked_at` and `revoked_by`, and an expired row stays. A database trigger makes revocation final. Creating and revoking hold the acting member's row first, before the token's row. Creating uses `FOR NO KEY UPDATE` so two creations by one member take turns. Revoking uses `FOR KEY SHARE` on the member and `FOR UPDATE` on the token. The application role may only update `last_used_at` (written at most about once an hour), `revoked_at` and `revoked_by`. [[#Members and invites|Removing a member]] ends all their tokens in the same transaction and keeps the rows.
- **What a token may do** is stored on it: read or read and write, and the explicit list of tool names it was given, so it never gains a tool added later. A member has at most 10 active tokens; the count is checked in the same transaction as the insert. Because rows are kept, a member may create at most 50 tokens in any 30 days, revoked ones included (`agent-tokens.creation-limit`); one more is refused with 409 `too_many_new_tokens`. The list returns at most 100 tokens: active ones first, newest first, then the most recently ended. A life is 30, 90 or 365 days, computed by the server.
- **The household's limits** are three columns of `households`: agent access on or off (on by default), the list of tools switched off (empty by default, so a new tool arrives allowed) and `agent_settings_version`, which grows with every real change. Only the owner changes them. A change names the tools to switch off or on and is applied to the stored list in one statement, so two windows changing different tools do not undo each other; the version lets a window ignore an answer older than what it shows.
- **Failed uses** are counted in `rate_limits`, under hashed keys, per address (an IPv6 address counts as its /64; `agent-tokens.failure-limit`, default 20 an hour) and per IPv6 /48 (`agent-tokens.failure-network-limit`, default 200). They are swept and count toward the flow's ceiling, where they are unprotected: at the ceiling a new one replaces the oldest ([[#What is evicted at the ceiling]]). That table is shared with the counters for household confirmation, invite mail, joining by invite and [[#Password reset|password reset]], but each flow has its own ceiling ([[#The ceiling of each flow]]), so failed token uses cannot crowd the others out; wrong sign-in tries have their own table, `sign_in_throttles`. A failed use is counted widest block first, and a block found over its limit ends the counting there: once a /48 is over its limit, a failed use from inside it adds to the /48's count only, and its /64 is neither counted nor given a row. So a paused block cannot turn the flow over for the others: failed uses leave at most `agent-tokens.failure-network-limit` + 1 rows per /48 an hour (201 by default). When the /48's hour ends, a /64 inside it is counted again from what it had reached before the pause, if its own hour is still running. When both are over, the wait announced is the /48's. An IPv4 address has no wider block and one counter. A valid token is always accepted, whatever its address has done: only a failed use is counted, and past either limit a failed use gets 429 with the wait in place of 401, until the hour ends. So one address cannot lock out other households' agents. Each counter is one atomic upsert, and a row counts toward the ceiling only once its transaction has committed. Changes to tokens and limits are limited per member (`agent-tokens.write-rate-per-minute`, default 10, `agent-tokens.write-burst`, default 5).

Custom domains remain a planned paid option. The resolver design leaves room for them.

Rejected alternative: one container and database per household. It isolates well but multiplies cost and operations per sign-up and makes upgrades and migrations a fleet problem.

## Household email confirmation

The member-facing rules are in [[product#Joining and signing in]]. Pending confirmations live in a separate table from households and sign-in credentials. Household routes in the web app and authenticated backend operations still require a member session. The server issues that session only when it accepts the emailed token and the password chosen on the signup form.

Signup and [[#Members and invites|member invitations]] share name validation. A name must have at least one visible character after trimming. Combining marks and private-use characters can accompany a visible character. A name with no visible character receives the localized `422 invalid_name` response.

The token is random, single-use and valid for 24 hours. The database holds its hash. Opening the email link renders the public `/confirm` screen. Its token is carried in the URL fragment. The browser removes the fragment from the visible URL and holds the token in memory until the person submits the form. An explicit submission checks the password for that request, consumes the token and creates the household, owner and session together. Confirming a different signup request requires the password for that request. If the browser presents an active session, confirmation answers with 409 `confirmation_already_signed_in` and leaves both the session and the link usable.

Forced row-level security scopes pending confirmation reads to the token hash presented in an identity transaction. The service checks the password after that transaction ends. A confirmation transaction scopes writes to the new household and the presented hash. It deletes the live pending row and creates the household, first member, credentials and session in one transaction. A failed write rolls back the deletion. A migration-owned function uses the database clock to sweep expired confirmations in batches.

The signup response is the same for an available and an already registered address. A worker looks up the address after the request hands off the message, then sends either a confirmation link or a sign-in link. Each instance queues at most 16 deliveries, including the one in progress. When the queue is full, the request gets the same 503 retry response regardless of the recipient's cooldown. Queued deliveries live in memory. After a restart or failed delivery, the person can request another link once the cooldown ends. The worker allows up to 30 seconds for the address lookup and gives the SMTP send its own configured timeout.

Signup uses the household creation limits for the client's address and network, plus a one-minute cooldown for the recipient. Confirmation limits are 20 attempts per address, 200 per IPv6 /48 and 10 per token per hour. These counters use hashed keys in PostgreSQL and apply across instances. When a wider network limit refuses a request, no narrower counter is allocated. If the flow's counters are at their ceiling ([[#The ceiling of each flow]]) and the request needs a new counter, room is made for it ([[#What is evicted at the ceiling]]); the app returns 429 with `Retry-After` only when no room could be made. Email uses the signup language, with plain text and simple HTML. Mail settings are required to start `homeganizr serve`. See [[deployment#Mail server]].

```mermaid
sequenceDiagram
    actor Person
    participant Web as Web app
    participant API as Backend
    participant Inbox
    Note over Web,Inbox: This path shows a new signup with queued confirmation mail
    Person->>Web: Enter signup details and password
    Web->>API: Request email confirmation
    API-->>Web: Check your inbox
    API->>Inbox: Send confirmation link
    Person->>Web: Open confirmation link
    alt Browser already knows it is signed in
        Web-->>Person: Offer to open the signed-in account
        Person->>Web: Choose Open signed-in account
        Web-->>Person: Open Now
    else Confirmation form opens
        Person->>Web: Enter signup password
        Web->>API: Submit token and password
        alt API detects an active session
            API-->>Web: 409 with the session and link unchanged
            Web-->>Person: Offer to open the signed-in account
        else Link cannot be used
            API-->>Web: 410 unusable link
            Web->>Web: Forget the token
            Web-->>Person: Show recovery with the action for the current session
        else Link and password accepted
            API->>API: Consume token and create household and session
            API-->>Web: Set session cookie
            Web-->>Person: Open household
        end
    end
```

## Password reset

The member-facing rules are in [[product#Forgotten password]]. A reset follows the pattern of [[#Household email confirmation]] and [[#Members and invites|invites]]: a random token sent by email, only its hash stored, carried in the URL fragment of a public screen (`/reset-password`), exchanged together with a password for a session. It reuses their mail queue, counters, password queue and session code. Neither operation is an MCP tool.

| Operation | Address | Who | Notes |
|---|---|---|---|
| Ask for a link | `POST /api/v1/password-reset-requests` | Public | Email. 202 with no body, whatever the address. 400 `invalid_request`, 403 `cross_origin`, 422 `invalid_email` (shape only), 429, 503 `unavailable`. The session is neither read nor changed. |
| Choose a new password | `POST /api/v1/password-resets` | Public | Token and password; 201 with the `Me` resource and the session cookie. 400 `invalid_request`, 403 `cross_origin`, 409 `password_reset_already_signed_in` (session and link both left as they are), 410 `password_reset_link_unusable`, 422 `password_too_short`, 429, 503 `unavailable`. |

- **The request learns nothing about the address.** It checks the shape of the email, charges the limits, reserves a place in the mail queue (16 per instance, 503 when full) and answers 202. It does the same work and writes the same counter rows for a member's address and for any other. Only the mail worker looks the address up, after the answer has gone. For an address without a current member (unknown, a removed member, or only a waiting invite) the worker sends nothing, stores nothing and logs nothing. (Known gap: a member removed in the instant between the worker's lookup and the storing of the link produces one "password reset delivery failed" Error line; nothing is stored or sent. It has a follow-up, "Password reset: a removal racing the mail worker logs a delivery error".)
- **Storage.** `password_resets` holds the token's SHA-256 as its key, the member and household, when it was created and when it stops working (`password-resets.lifetime`, default 1h, between 5m and 24h). Row-level security is enabled and forced, with grants per column and per command. A link is created only by a migration-owned function, `issue_password_reset`, called in the member's household transaction: it holds the member's row (`FOR KEY SHARE`), requires a current member with a live credential, then inserts. The application role has no INSERT on the table, and a link lasts at most 24 hours by a check on the table. Outside any household, a transaction can read or delete only the row whose hash it presents in `app.password_reset_token_hash`. No code path lists resets or emails across households. The rows follow the member: removing a member deletes their links in the same transaction, and a link cannot be created for a member whose removal has committed. One window remains: a removal that commits after the link is stored and before the mail leaves still lets that one message go out; its link is already deleted and answers 410.
- **A newer link replaces the earlier ones only once the mail is accepted.** The worker stores the new link, sends the message, and after the mail server accepts it deletes that member's links created before this one (`supersede_password_resets`). A newer link is never retired by an older message, even when the older message is accepted last. If the send fails or is cut short by a shutdown, the worker deletes the new link and leaves the earlier ones alone. Several links for one member can therefore be live for a moment; each works once.
- **Choosing the password** runs in one database function, in one transaction: it holds the member's row (`FOR NO KEY UPDATE`, first in the lock order, so a removal under way wins and the answer is 410, and so it takes turns with the retiring of earlier links), claims the link by its hash and checks its expiry on the database clock, writes the new Argon2id verifier, deletes all the member's links and all their sessions, expired ones included, and the new session is created. It locks the member's sessions all at once or waits while holding none, so it cannot deadlock with the session sweep, which for its part never waits on a held session; that wait is bounded by the statement timeout, after which the answer is 500 and the link still works. Any failure rolls the claim back, so a link is never spent by a reset that did not happen: a database failure answers 500 and the same link works again.
- **A sign-in under way cannot outlive a reset.** After checking the password, sign-in holds the member's row and then the credential (`FOR SHARE`, through the owner function `hold_credential_verifier`) and is refused with the ordinary 401 `invalid_credentials` if the verifier is no longer the one it checked. Writing the new password waits for such a sign-in, and the reset then deletes its session. A try refused this way, or because the member was removed meanwhile, stays counted as a wrong try. Any other failure after the password check (the database, a client that left) gives the try back. Once the session is committed the sign-in succeeds whatever follows: if giving the try back fails, a Warn is logged with the ids and the try stays counted. The database receives the hash of the token, never the token. After commit the member's other open windows receive `session.ended` ([[live-updates#Session checks]]). [[#Agent tokens]] are not touched.
- **One answer for a link that cannot be used.** Unknown, used, replaced, too old, or for a member since removed: always 410 `password_reset_link_unusable`.
- **Limits**, under hashed keys in `rate_limits`, across instances. Per recipient address: one message a minute and `password-resets.recipient-limit` (5) an hour; past that the message is suppressed and the answer is still 202. When the flow's counters are at their ceiling, room is made for the recipient's counters like for any other ([[#What is evicted at the ceiling]]); the message is suppressed for lack of room only when none could be made. Per network address (an IPv6 address counts as its /64): `password-resets.request-limit` (5) requests an hour; per IPv6 /48: `password-resets.request-network-limit` (50); past either, 429 with `Retry-After`, whatever the email. Choosing a password uses the confirmation limits (20 tries per address and 200 per /48 an hour) plus 10 tries an hour per token.
- **Sign-in counters are separate.** Neither operation counts as a sign-in try or clears a sign-in count ([[#Sign-in and creation limits]]).
- **Clean-up and logs.** Expired links are swept in batches, on the same timer as the expired sessions and confirmations. Log lines carry ids only, never an email or a token ([[observability#Logging]]).
- **Known limit.** A member's message keeps the mail worker busy while it is sent, so a full queue (503) is slightly more likely just after requests for members' addresses. Signup and invites share this.

```mermaid
sequenceDiagram
    actor Person
    participant API as Backend
    participant W as Mail worker
    participant Inbox
    Person->>API: ask for a link (email)
    API->>API: check the shape, charge the limits, reserve a queue place
    API-->>Person: 202, the same for every address
    API->>W: queue the request
    W->>W: look the address up
    opt a current member has that email
        W->>W: store the new link (hash only)
        W->>Inbox: mail with the link, in the member's language
        alt mail accepted
            W->>W: delete the member's earlier links
        else mail refused
            W->>W: delete the new link, earlier ones keep working
        end
    end
    Person->>API: token and a new password
    alt link usable
        API->>API: one transaction: claim the link, set the password, end all sessions and links, new session
        API-->>Person: 201, signed in on this device
    else unknown, used, replaced, too old, member removed
        API-->>Person: 410
    end
```

## Members and invites

Member and invite reads, limits and uniqueness rules apply to current rows. The identity lookup for an invite also excludes withdrawn rows. See the [[product#Principles|deletion rule]].

Restrictive row-level policies hide removed rooms, members and invites from the application role, including identity lookups. Removal runs through household-scoped database functions that check the actor and perform the mark and clean-up together. Foreign keys still enforce household and row identity. New task assignments and other operational references also check that the target is current and lock it against removal. The audit fields can still name a former member. The task editor's [[scheduling#Completion history|completion history]] is read in the household's snapshot through the same policies, so a completion by a removed member keeps its date and carries no member id.

The member-facing rules are in [[product#Members and invites]]. An invite follows the pattern of [[#Household email confirmation]]: a random token sent by email, only its hash stored, carried in the URL fragment of a public screen (`/join`), and exchanged together with a password for a member and a session. It reuses that slice's mail queue and counters.

**Storage.** `invites` is household data under the rules of [[#Households and tenancy]]: row-level security enabled and forced, grants per column and per command. A row holds the household, the token's hash (unique), the email (in [[#The stored form of an email|the stored form]]), the name, when it was created and last sent, and when it stops working. A household can have one waiting invite per email. The unique index on household and email excludes withdrawn invites, so the new invite can coexist with the retained row. Besides the household policy, a second policy lets a transaction that has **no** household set read the one row whose token hash it presents; that is the only way the public join request finds an invite, and no code path lists invites or emails across households. Invites whose time has passed are not swept: they stay, shown to the owner as run out, until sent again or withdrawn, and the ceiling below bounds them. The instance's clock is used for the initial expiry check. The database clock decides expiry when the invite is claimed.

**Operations.** None is an MCP tool (`x-mcp: false`; [[product#Members and invites]], "Agents"). `listMembers` stays one, and says which member is the owner. The owner check is one function, `requireOwner`, shared with the owner's time-zone change ([[scheduling#The owner changes the time zone]]).

| Operation | Address | Who | Notes |
|---|---|---|---|
| List waiting invites | `GET /api/v1/invites` | Owner | Id, name, email and the time the link stops working. Nothing about whether the email has an account. |
| Invite | `POST /api/v1/invites` | Owner | 201. Refusals: 409 `already_invited`, 409 `household_full`, 422 `invalid_name`, `invalid_email`, 429, 503 `unavailable`. |
| Send again | `POST /api/v1/invites/{inviteId}/resend` | Owner | An eligible resend commits the replacement token before handing the message to the queue. A suppressed resend preserves the previous token. 404 `invite_not_found`, 429, 503. |
| Withdraw | `DELETE /api/v1/invites/{inviteId}` | Owner | 204. 404 `invite_not_found`. |
| Join | `POST /api/v1/invite-acceptances` | Public | Token and password; 201 with the `Me` resource and the session cookie. 403 `cross_origin`, 409 `invite_already_signed_in` (session and link both left as they are), 410 `invite_link_unusable`, 422 `password_too_short`, 429, 503 `unavailable`. |
| Remove a member | `DELETE /api/v1/members/{memberId}` | Owner | 204. 404 `member_not_found`, 409 `owner_cannot_be_removed`, 503. |

- **Owner only.** A member who is not the owner gets 403 `not_household_owner`. An id of another household gets the same 404 as an unknown id.
- **One answer for a link that cannot be used.** Unknown, used, withdrawn, replaced, too old, or for an email that has meanwhile got an account: always 410 `invite_link_unusable`.
- **Nothing tells the inviter whether an email has an account.** The request stores the invite independently of whether the address has an account. Only the mail worker looks it up. The mail queue has 16 places per instance. The service reserves a place after its initial invite checks and before charging the mail limits. When the queue is full it returns 503. The worker later sends a join link or a short message without a link if the address has an account. Such an invite can never be redeemed: joining re-checks the email inside its transaction. The mail is in the inviter's language, plain text and simple HTML. It carries no text the sender chose (decided after the security review): the inviter is named by their sign-in email address, which was confirmed by mail, the invited person by no name, and the subject names nobody. It states the link's lifetime in whole days, rounded up.
- **The ceiling.** Members and waiting invites together are at most five per household, the number of colour markers. Inviting and joining count them under a per-household advisory lock, the members lock, waited for at most 2 seconds (503 `unavailable` past that), like the rooms lock. A join also holds its household's row (`FOR SHARE`) from before it adds the member until it commits, for [[live-updates#Real-time events|the version of `Me`]]: a time zone change, which writes that row, waits for the join and then counts for the new member. The order of locks in a join is the members lock, the invite, the household's row, then the rows the join adds. A time zone change takes the household's row, then every member's row through its trigger. Any other write to the household's row (bringing tasks up to date, a change of the limits for agents) waits for a join in progress too, for at most the statement timeout.
- **Joining** looks the invite up by token hash outside any household, then takes the members lock in a redemption transaction for that invite's household. The database claim hashes the decoded link token and locks the matching waiting invite. It checks expiry with the database clock after both locks, then deletes the invite. The same transaction creates the member with the first free colour, the credentials and the session. Any failure rolls the claim back.
- **Withdrawing an invite** marks it with `deleted_at` and `deleted_by` under the [[product#Principles|deletion rule]]. Its link becomes unusable and the invite leaves the owner's list and the household ceiling. A new invite to the same email can take its place. An invitation whose link simply runs out is still waiting and can be resent or withdrawn.
- **Removing a member** marks the row with `deleted_at` and `deleted_by`. The same transaction retires their credentials, clears the password verifier, deletes their sessions and revokes their [[#Agent tokens|agent tokens]]. It also clears the member's assignments and detaches their name from the occurrences they acted on and the tasks they deleted. The hub pauses their event delivery before commit. After commit, active sockets receive `session.ended`, and windows still connecting recheck their session and return to sign-in (see [[live-updates#Session checks]]). Their name and email stay in the database (see [[deployment#Known limits]]). Inviting that address again creates a new member with their own credentials. The database protects the owner's row against removal by the application role.
- **Removal locks** follow the order in [[scheduling#Tasks and occurrences]]. The removal takes the household's tasks lock (503 `unavailable`, with the tasks-busy text, past 2 seconds), locks the affected tasks in id order, then locks the member's row. The tasks lock also serializes undo of a closed occurrence. Completing a repeating task holds the acting member's row while closing the occurrence and opening its successor, so that change runs wholly before or after a removal.
- **A request racing a removal never answers 500.** Every write that names the acting member holds that member's row (`FOR KEY SHARE`, the lock a foreign-key check takes) before it writes, at its place in the lock order: creating a task after the tasks lock, editing and undoing after the tasks lock and the task's row, completing and discarding after the task's row, signing in before the session is created (with `FOR NO KEY UPDATE`, taken before the credential, because it also counts the member's [[#Remembered devices|devices]]), creating or revoking an [[#Agent tokens|agent token]] before the token's row, creating a [[#Password reset|password reset]] link before the link's row. Creating an agent token, choosing a new password from a reset link and the retiring of earlier links hold it with the stronger `FOR NO KEY UPDATE`, so they take turns with each other. So it waits for a removal under way and is then refused: 401 `not_signed_in` for the removed member's own writes, 401 `invalid_credentials` for their sign-in, 422 `member_not_found` for someone assigning a task to them.
- **Mail limits.** Five counters, all in the `invites` flow, charged in this order in one identity transaction, the same for "invite" and "send again" so that two requests never take the rows in opposite orders:

  | Counter | Key | Limit | Window | Protected | Over the limit |
  |---|---|---|---|---|---|
  | `invite_household_recipient` | household and mailbox | 1 | 1 minute | yes | 429 `too_many_requests` |
  | `invite_household` | household | `invites.household-mail-limit` (20) | 1 hour | yes | 429 `too_many_requests` |
  | `invite_household_daily` | household | `invites.household-daily-mail-limit` (30) | 24 hours | yes | 429 `invite_daily_limit` |
  | `invite_deployment` | one fixed value | `invites.deployment-mail-limit` (100) | 1 hour | yes | 429 `invite_mail_paused` |
  | `invite_recipient` | mailbox | 1 | 1 minute | no | the message is not sent; the caller is not told |

  - Every 429 carries `Retry-After`. The app does not show it: each code has its own plain note ([[product#Members and invites]], "How often mail is sent").
  - **A refusal costs nothing.** The first four counters refuse, and a refusal rolls the whole transaction back, so no counter keeps a count, no invite is stored and no link is replaced. When a later step refuses instead (`already_invited` or `household_full` found under the lock, the busy lock, an invite that is gone), every count is given back, the day and the deployment counts included. Giving back is best effort and a failure is logged at Warn.
  - **Counted before anything looks the address up.** The limits depend on the household, the mailbox and the deployment only. Whether the address has an account is known to the mail worker alone, after the answer, so a limit and its note say nothing about membership.
  - **A window starts at the first message counted in it** and is not a calendar hour or day. Two windows that follow each other can therefore put their messages close together: one household sends at most 30 messages in a window and at most 60 in any 24 hours; the deployment sends at most 100 in a window, at most 200 in any 60 minutes and **at most 2,500 in any 24 hours** (24 hours can touch 25 windows). That last number is the bound for a deployment with the default settings, however many households exist and whoever created them.
  - **The mailbox.** For the two counters keyed by mailbox, the local part of the address is cut at the first plus sign, so `kim+home@example.org` and `kim+work@example.org` are one mailbox (`mailboxKey`). An address whose local part starts with the plus sign is taken whole. This is a counter key and nothing else: the invite stores the full address, tag included, and the unique index, "Already invited", the join and sign-in compare the full address. Forms that differ by encoding are already one by the time the key is made, since `mailboxKey` receives [[#The stored form of an email|the stored form]]. Some mail providers do not treat the plus sign as a tag; two such mailboxes then share a minute, which costs a wait and nothing more.
  - **Suppressed messages count.** A message that the mailbox minute suppresses has already used the household's hour and day and the deployment's hour. The bound is therefore on messages counted, and the mail really sent is never more.
  - **Protected rows.** The household's three rows and the deployment's row are protected while their window runs ([[#What is evicted at the ceiling]]), so a flood that turns the flow over cannot give a household its day back or reset the deployment's hour. If the deployment's row is missing and no room can be made for it, the request is refused like any other that cannot get a row.
  - **The operator's signal.** When the deployment's limit refuses a message, one Warn line is written, at most once per sweep interval and with no household, member or request in it ([[observability#Logging]]).
  - **During a rolling upgrade** an instance still on the previous version charges neither new counter, and its sweep removes a day row about an hour after it started. The bound and the day limit therefore hold once every instance runs this version.
- **Fairness** (orchestrator's decision, 2026-12-13, for the owner to confirm). The deployment's limit is shared, so it has to be said who can use it up, and for how long.
  - **One household cannot.** With the default settings a household sends at most 20 messages in an hour and 30 in a day, against 100 an hour for the deployment. An operator who raises the household limits raises `invites.deployment-mail-limit` with them (see the last point).
  - **Several households together can.** When the hour is used up, every household gets the pause note until that hour's window ends: **at most 60 minutes**, after which mail is sent again without anyone doing anything.
  - **A set of households can use up each new hour as it starts, for as long as they like.** A household's day starts again 24 hours after its first message, so the same households come back every day. Keeping the pause up all day takes 2,400 messages a day: about 80 households at 30 messages each, created once. One network address can create them in 16 hours (5 an hour), and they need not be new afterwards. No cap can prevent this while anyone may create a household: households that send little cannot be told apart from an attacker's, and a share kept aside for each household would bring back the unbounded total that the cap exists to end. The bound on mail was chosen over the guarantee to invite. Nothing else in the app is affected: sign-in, joining by a link already sent, and password reset do not use this counter.
  - **What the operator does.** The Warn line says the pause is happening. Closing household creation (`households.creation-open=false`) stops new households only: those that already exist keep their 30 messages a day each, so the pause can go on. To end it, the operator removes the households that send. They are the `household_id` of the Info lines `member invited` and `invite sent again` around the time of the Warn line ([[observability#Logging]]), or the households with the most recent rows in `invites`. The app has no screen for removing a household; it is done in the database. Raising `invites.deployment-mail-limit` also ends the pause, but only until the senders grow in the same proportion, and it raises the bound on mail by the same factor.
  - **Household limits above the deployment's** let one household pause everyone. A household is held by the lower of its two limits, so that takes both: the app writes a Warn at startup when `invites.household-mail-limit` and `invites.household-daily-mail-limit` are both at or above `invites.deployment-mail-limit`, and starts all the same.

  ```mermaid
  flowchart TD
      R[Invite or send again] --> M{Household wrote to this mailbox in the last minute?}
      M -- yes --> W[429 too_many_requests]
      M -- no --> H{Household's hour used up?}
      H -- yes --> W
      H -- no --> D{Household's day used up?}
      D -- yes --> DL[429 invite_daily_limit]
      D -- no --> G{Deployment's hour used up?}
      G -- yes --> P[429 invite_mail_paused, one Warn line]
      G -- no --> X{Another household wrote to this mailbox in the last minute?}
      X -- yes --> S[Answered as sent, no mail]
      X -- no --> Q[Mail queued]
  ```
- **Delivery suppression.** Across the deployment, the caller still gets 201 or 200 when the mailbox cooldown (`invite_recipient`) suppresses the message. A missing mailbox counter at capacity also suppresses delivery. For a resend, suppression leaves the old link and displayed expiry alone. An allowed resend commits a new token before queuing mail. If delivery later fails, the old link can already be invalid.
- **Queue and counters.** Validate owner, input and household capacity, reserve a queue place, charge counts, then run the household transaction. A request holds a queue place while its counts are charged, so at most 16 requests per instance hold a count that may still be given back. Refunds after a refusal are best effort and failures are logged at Warn. A suppressed message stays unsent if an earlier request later refunds its count.
- **Accepting an invite.** See [[#What is evicted at the ceiling]] for the counter ceiling. Acceptance uses the same address and IPv6 network limits as confirmation, plus 10 tries an hour per token. A link lasts `invites.lifetime` (default 168h).
- **Events and logs.** `members.changed` and `invites.changed` (see [[live-updates#Real-time events]]). One Info line per change (`member invited`, `invite sent again`, `invite withdrawn`, `member joined`, `member removed`, and the worker's `invite email sent`), with ids only: never a name, an email or a token.

```mermaid
sequenceDiagram
    actor Owner
    participant API as Backend
    participant W as Mail worker
    actor Person as Invited person
    Owner->>API: invite (name, email)
    API->>API: store the invite, hash of the token only
    opt Delivery is allowed
        API->>W: queue the mail
    end
    par Response
        API-->>Owner: 201, listed as invited
    and Queued delivery
        opt Mail was queued
            W->>W: check whether the email has an account
            alt no account
                W->>Person: mail with the join link
                Person->>API: token and a password
                API->>API: claim the invite, create member, credentials, session
                API-->>Person: signed in
            else has an account
                W->>Person: short mail, no link
            end
        end
    end
```
