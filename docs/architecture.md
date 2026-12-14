# Homeganizr — architecture

Status: The Go API and React app serve the [[product#Screens in v1|implemented screens]]. Household isolation, live updates, the scheduling engine and operator observability are in use. A member's agent uses the household through [[mcp#Member access|MCP with a personal access token]].

This note describes the backend's layers, conventions and dependencies. The linked notes cover the parts that have their own rules.

## Architecture topics

| Note | What it covers |
|---|---|
| [[tenancy\|Household data and tenancy]] | Row-level security, sessions, rooms and membership. |
| [[scheduling\|Scheduling and storage]] | Task and occurrence transactions, dates and roll-forward. |
| [[frontend\|Frontend architecture]] | Theming, query state, forms and the task screens. |
| [[live-updates\|Live updates over WebSocket]] | The event contract, delivery, connection lifetime and reconnects. |
| [[mcp\|Model Context Protocol]] | Tool generation, transport and the shared request pipeline. |
| [[observability\|Observability]] | Operator metrics and the logging standard. |
| [[translations\|Translations]] | Language, format preferences and catalogue checks. |
| [[development\|Local development]] | Tooling, tests, worktrees and secrets. |

## Requirements

| # | Requirement | Source |
|---|---|---|
| R1 | The project is open source. Nothing secret may ever be committed. | Owner |
| R2 | The same codebase serves self-hosting and a future cloud version with many households. | Owner |
| R3 | The backend must be fast under load. | Owner |
| R4 | The API is contract-first: the OpenAPI document is updated first, code is generated from it, and generated code is never edited by hand. | Owner |
| R5 | Every change that another screen needs to know about is pushed over WebSocket, to one member or to the whole household. | Owner |
| R6 | Mainstream, proven languages and frameworks only. | Owner |
| R7 | Clear layering with standard patterns: repositories, and a cache layer around database reads that may start as a pass-through. | Owner |
| R8 | Colours are driven by CSS variables so that colour variants can be offered later by swapping variable values. | Owner |
| R9 | Development does not pollute the local system: tools come from mise, services from Docker. | Owner |
| R10 | The Docker setup includes the database, Redis or an open-source fork, Grafana and Loki. | Owner |
| R11 | The owner can track the app's performance, including database query performance through a dedicated repository layer. | Owner |
| R12 | Members can connect an AI agent to their household through MCP. | Owner |
| R13 | A command generates and keeps in step the storage stubs, the cache pass-throughs, the metrics wrappers and the query-log wrappers from the repository interfaces. Cache and metrics are switchable by configuration. | Owner |

## Layers

Dependencies point downward only.

| Layer | Responsibility |
|---|---|
| Transport (generated) | HTTP routing, request and response types. Generated from the OpenAPI document. Never edited. |
| Request pipeline (`backend/internal/api/`) | Hand-written, one instance for HTTP and MCP: the body limit, operation and origin checks, member resolution, contract validation, parameter decoding and the handler. It also supplies standard error responses. A JSON body is read once, by a strict decoder (`strictjson.go`), and the handler receives exactly the value that was validated. |
| Handlers | Implement the generated server interface. Translate between transport types and domain types. No business rules. |
| Services | Business rules. They call the scheduling engine, a separate package of pure functions with no I/O and no clock (`internal/schedule`): dates are whole days in its own `Date` type, and "today" is always a parameter, so it can be tested exhaustively. |
| Repositories (interfaces) | What the services need from storage, expressed per aggregate (tasks, occurrences, members, rooms, households, agent tokens). |
| Cache | Wraps each repository behind the same interface. A pass-through at first. Optional, by configuration. |
| Query metrics | Wraps each repository behind the same interface and records the duration and outcome of every call. Optional, by configuration. |
| Query log | Wraps each repository behind the same interface and logs every call at Debug, and a slow call at Warn. Always present; the log level decides what is written. |
| Storage | The database implementation of the repositories. |
| Events | A publisher interface the services call after a change. Delivers to WebSocket connections. |

HTTP and MCP enter the same pipeline. The public MCP health tool reaches its handler. A household tool call without a member stops in the pipeline with `not_signed_in`.

```mermaid
flowchart TD
    Browser[Browser] --> HTTP[Transport, generated from the contract]
    Agent[AI agent] --> MCP[MCP tools, generated from the contract]
    HTTP --> Pipeline[Request pipeline]
    MCP -->|Public health, and member tools with a token| Pipeline
    Pipeline --> Handlers[Handlers]
    Handlers --> Services[Services]
    Services --> Engine[Scheduling engine, pure functions]
    Services --> Repos[Repository interfaces]
    Services --> Events[Events publisher]
    Repos --> Cache[Cache, optional]
    Cache --> Metrics[Query metrics, optional]
    Metrics --> Log[Query log]
    Log --> Storage[Storage, PostgreSQL]
    Events --> WS[WebSocket connections]
```

## Repository layers and their generator

Each repository interface in `backend/internal/store/` defines the methods its four implementations must provide. The generator at `backend/tools/repogen` reads the interfaces during `mise run generate`.

| Struct | What the generator writes for each interface method | Hand-written code |
|---|---|---|
| Storage (PostgreSQL) | If the method is missing: a stub that returns a "not implemented" error. | The real query. Once written, the generator leaves the method alone. |
| Query metrics | Always: a method that times the call, records duration and outcome under the repository and method name, and calls the next layer. | None. Fully generated. |
| Query log | Always: a method that times the call, logs repository, operation, duration and outcome at Debug, logs a Warn when the call is slower than `database.slow-query-threshold`, and calls the next layer. Never arguments, results or error text. | None. Fully generated. |
| Cache | If the method is missing: a pass-through to the next layer. | Real caching for a method, when wanted. Once written, the generator leaves the method alone. |

How it finds and names things:

- It processes every exported interface in `internal/store/` whose name ends in `Repository`. `HealthRepository` produces `health_gen.go` in `internal/store/postgres/`, `internal/store/querylog/`, `internal/store/querymetrics/` and `internal/store/cache/`.
- Every interface method must take `context.Context` first and return `error` last; the generator refuses anything else.
- The storage and cache struct declarations and constructors are hand-written. The cache struct must have a field `next` of the interface type.
- The metric is `homeganizr_repository_call_duration_seconds`, labelled `repository`, `method` and `outcome` (`ok` or `error`).
- Both switches, `repository.cache.enabled` and `repository.metrics.enabled`, default to on.

Rules:

- Generated code goes in `*_gen.go` files that are never edited. Hand-written methods live in a sibling file on the same struct; the generator detects them and does not generate that method.
- Removing or renaming an interface method removes its generated code on the next run. A hand-written method that no longer matches the interface makes the generator fail with a message naming it.
- Each struct carries a compile-time assertion that it satisfies the interface.
- A method promoted from an embedded type counts as hand-written. Storage structs therefore hold sqlc's `Queries` in a named field and never embed it; embedding it makes the generator fail.
- `mise run check-generated` fails if a storage stub remains, so "not implemented" cannot reach a release. The stub returns an error and does not panic, so a forgotten method fails one request, loudly, and not the process.

Wiring, at startup, from configuration:

- The chain is storage, then query log, then query metrics, then cache, then the services. The query log and metrics measure calls into storage, including work inside each repository method. Cache hits bypass both wrappers.
- The query log is always in the chain. With Debug off, it still measures the call to decide whether to log a slow-query warning.
- A layer that is switched off is simply not placed in the chain. No no-op type is needed: the services hold the interface and cannot tell the difference.
- Cache hit and miss counts belong to the cache layer when real caching is added.

## Go conventions

- **Context everywhere.** One root context is created in `main`, cancelled on interrupt or termination, and passed down to every component. Every function that does I/O or can block takes `ctx` as its first parameter, from the handler through service, cache, metrics and repository to the database call. Goroutines are started with a context and stop when it is cancelled.
- `context.Background()` and `context.TODO()` appear only in `main` and in tests. A context is never stored in a struct.
- The request id, the tenant context and logger attributes travel in the context.
- The linter enforces these rules (contextcheck, noctx, containedctx, fatcontext), and the logging rules: sloglint requires the context-aware `slog` calls, constant messages and constant snake_case keys, global `slog` calls are banned, and so are printing (`fmt.Print*`, `print`, `println`, writing to standard output or error directly), the standard `log` package and building a logger anywhere but in the logging package and its test helper, in `backend/internal/` and `backend/cmd/`. Command writers and raw file handles are banned the same way. The marked exceptions are the bridge that sends net/http's own error log through `slog`, the table printed by `migrate status` and the output of `version`; every `//nolint` must name its linter and give a reason. Generators under `backend/tools/` are command-line tools and may print.
- Configuration is read once, by Viper, from flags, then environment variables prefixed `HOMEGANIZR_`, then an optional file, into one typed struct validated at startup. Application code reads configuration from that struct.

## HTTP server rules

- The public HTTP router sets `Cache-Control: no-store` on responses for `/api` and paths under `/api/`, including refusals and errors.
- Every request gets a server-generated request id. The server ignores incoming `X-Request-Id` headers.
- The server sets read, write and idle timeouts, a header size limit (64 KiB), a body size limit (1 MiB) and a per-request deadline (15 s). All are configuration (`http.*`).
- In-flight requests are allowed to finish on shutdown, up to the shutdown timeout.
- The recovery middleware logs the panic and stack and increments the panic counter. It writes the standard error response if headers are still uncommitted. It lets `http.ErrAbortHandler` propagate.
- When authentication or a handler observes client cancellation, the error path can record 499 in the request log with the cancellation detail at Debug.
- Error responses contain a stable `code` and a translated `message`. A validation message identifies the field and the rule when it can. Malformed requests can get a general message. Diagnostic detail follows the [[observability#Logging|logging standard]].
- Decoding and OpenAPI validation generally fail with 400. Validation of a time-of-day field's pattern or length returns 422 `invalid_time_of_day`. A schedule that fails a domain rule returns 422 `invalid_schedule`. Domain refusals also use other statuses, such as 409 for a conflict. Messages can include a value the server parsed and formatted, such as a date.
- JSON body fields declared as integers accept whole numbers written with a zero fraction, such as `1.0`. Path and query integers go through the generated parameter binders.
- Request bodies use JSON. An explicit non-JSON content type is refused with 415. A missing content type goes through contract validation. Generation fails if the contract declares a non-JSON request body.
- JSON keys must match the contract exactly, including case. The strict decoder refuses, with 400: a key that matches a contract property only loosely (case, Unicode folding, `-` and `_`), duplicate keys, anything after the first value, invalid UTF-8, numbers out of range, and nesting deeper than 64.
- The database pool sets a statement timeout and an idle-in-transaction timeout (`database.*`), and the server refuses to start if the database is unreachable: the startup check retries an unreachable database, with a growing pause, and gives up after 10 seconds. A database that says it is starting up or shutting down is retried too. Any other error answer, such as a wrong password, is not retried.
- At the request deadline the middleware cancels the request context. When the handler returns, the middleware logs a timeout at Warn and writes 504 `timeout` if the response is still uncommitted.
- A shutdown that has to cut requests off at the shutdown timeout logs a Warn and still exits cleanly.
- Storage code keeps PostgreSQL `date` values as `pgtype.Date`; repositories convert them to the engine's `schedule.Date`.

## Stack

| Concern | Choice |
|---|---|
| Command line and configuration | Cobra and Viper. Subcommands `serve`, `migrate`, `version`. |
| HTTP server | Go standard library `net/http` with the chi router |
| Server code generation | oapi-codegen, strict-server mode, from `api/openapi.yaml` |
| Request validation | kin-openapi's `openapi3filter`, called from the request pipeline against the operation the router matched, with the project's strict JSON decoder. Same document as the generated code. |
| MCP | `github.com/modelcontextprotocol/go-sdk`; tools generated from `api/openapi.yaml` |
| Database access | pgx v5 with its connection pool; sqlc generates typed Go from SQL queries |
| Migrations | goose. Plain SQL files, and a Go migration where rows must be rewritten by a rule that lives in Go ([[tenancy#The stored form of an email]]) |
| WebSocket | `github.com/coder/websocket` |
| Logging | `log/slog` from the standard library, JSON output |
| Translations | go-i18n on the server; i18next with react-i18next in the browser |
| Identifiers | UUID version 7 for stored domain IDs. Request IDs use `uuid.NewString()`. |
| Passwords and sessions | Passwords use Argon2id from `golang.org/x/crypto`. PostgreSQL holds hashes of opaque session tokens. |
| Scheduling engine | Written in the project on the standard `time` package. No recurrence library: the rule set is small and "repeats after completion" is not something those libraries model. |
| Process lifecycle | `golang.org/x/sync/errgroup` |
| Valkey client (when needed) | `github.com/valkey-io/valkey-go` |
| Go tests | Standard `testing` with `github.com/stretchr/testify`. Database tests create scratch databases on the configured PostgreSQL server. |
| Go test runner | gotestsum, a wrapper around `go test`, pinned in `mise.toml`. It prints one line per package and groups failures at the end, and writes the JUnit report CI publishes. |
| Go lint | golangci-lint |
| Frontend routing | React Router |
| Frontend styling | Plain CSS with variables, in CSS modules. No component library. |
| Frontend tests | Vitest with Testing Library; Playwright for browser tests, run in CI on `main` and on a pull request when asked with the `run-e2e` label |
| Fonts | Self-hosted through `@fontsource` (Bungee, Silkscreen, Atkinson Hyperlegible); nothing is loaded from a third party at runtime |
| Frontend build | Vite, React, TypeScript |
| Client code generation | openapi-typescript for types, openapi-fetch as the typed client |
| Runtime validation in the browser | Zod, with schemas generated from `api/openapi.yaml` by `@hey-api/openapi-ts` (Zod plugin only, version pinned exactly). Used for WebSocket messages; forms later. |
| Server data in the browser | TanStack Query |
| Tools and tasks | mise (`mise.toml`) |
| Services | Docker Compose (`compose.yaml`) runs PostgreSQL, Valkey, Mailpit, Grafana, Loki, Alloy and Prometheus. |
| Metrics library | `github.com/prometheus/client_golang` |
| Git hooks | `.githooks/`, enabled by `mise run setup` |

## Repository layout

| Path | Contents |
|---|---|
| `api/openapi.yaml` | The API contract. Edited first, always. |
| `backend/cmd/homeganizr/` | Program entry point and wiring. |
| `backend/internal/api/gen/` | Generated server code. Never edited. |
| `backend/internal/handler/` | Implements the generated server interface. |
| `backend/internal/service/` | Business rules. |
| `backend/internal/schedule/` | The scheduling engine: pure functions, no I/O. |
| `backend/internal/store/` | Everything about storage (owner's layout, 2026-12-05). The package itself holds the repository interfaces and domain types; services and handlers import only this. |
| `backend/internal/store/postgres/` | Repository implementations; `gen/` holds sqlc output, never edited. Imported only by the wiring and by tests. |
| `backend/internal/store/cache/` | Cache wrappers around repositories (pass-through). |
| `backend/internal/store/querymetrics/` | Query-metrics wrappers around repositories, generated; the shared collectors are hand-written. The metric and its label keep the word `repository`. |
| `backend/internal/store/querylog/` | Query-log wrappers around repositories, generated; the shared `QueryLog` they call is hand-written. The log field and message keep the word `repository`. |
| `backend/internal/observability/` | The logger, the request id, the shared log keys, HTTP metrics. |
| `backend/internal/logtest/` | Test helper that captures log lines so tests can assert them. |
| `backend/internal/api/` | The request pipeline shared by HTTP and MCP: validation, exact property names, error answers. |
| `backend/internal/mcp/` | MCP server and tools. `fixture/` holds the test harness and generated code. |
| `backend/internal/toolcatalog/` | The generated list of member tools with their group and whether they change something, for the [[mcp#Member access|tool policy]] and the House screen. |
| `backend/tools/repogen/` | The repository-layer generator. |
| `backend/tools/mcpgen/` | The MCP tool generator. |
| `backend/tools/errgen/` | Lists the project's own error texts, for the allowlist that decides what an error may show in the log. |
| `backend/internal/config/` | The typed configuration struct, loaded by Viper. |
| `backend/internal/tenant/` | The tenant context. |
| `backend/internal/auth/` | The authenticator: from a carried proof to a member of a household. |
| `backend/internal/clientaddr/` | The client's network address, with trusted proxies. |
| `backend/internal/events/` | Event publisher and WebSocket hub. |
| `backend/db/migrations/`, `backend/db/queries/` | SQL migrations and sqlc queries. An index on a table that already holds rows is built without blocking writes: the migration is marked `-- +goose NO TRANSACTION`, drops the index concurrently if it exists (a concurrent build that failed leaves an invalid index behind, and this lets the migration run again), then creates it concurrently. The down drops it concurrently. |
| `web/` | The React app; `web/src/api/gen/` holds generated client types, never edited. |
