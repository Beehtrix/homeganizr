---
title: Observability
tags:
  - architecture
---

# Observability

Status: The backend emits structured logs and metrics. Docker provides the local observability stack.

Part of [[architecture]]. See [[development#Local tooling]] for the development stack and [[deployment#Other requirements]] for production constraints.

## Signals

The owner must be able to track the app's performance.

| Signal | Produced by | Stored in | Viewed in |
|---|---|---|---|
| Logs | The backend, as structured JSON on standard output, a request line from the public middleware with `method`, `route`, `status`, `duration_ms`, `bytes` and `request_id` (plus the household id on authenticated requests) | Loki, collected from the containers by Grafana Alloy | Grafana |
| Metrics | The backend's `/metrics` endpoint. Covers HTTP and repository calls, WebSocket activity, the roll-forward job, the database pool, and the Go runtime and process | Prometheus | Grafana |

- Grafana, Loki, Alloy and Prometheus run in the compose file, with the data sources and a starter dashboard provisioned from files in `ops/`.
- `/metrics` has its own unauthenticated listener (`metrics.addr`, default `127.0.0.1:9090`). The backend container binds it inside the Compose network for scraping by Prometheus. Compose publishes Prometheus on host port 9091. See [[deployment#Other requirements]] for the operator's network restrictions.
- Metric labels take values from fixed sets only (HTTP method from a known list, route as the matched pattern, `unmatched` when no route matches, including a known path with the wrong method), never from raw request input.
- `homeganizr_http_panics_total` counts panics in MCP tools as well as in HTTP handlers.
- The Alloy collector, limited to this project's containers, reads logs through the Docker socket, which is equivalent to full control of the host. This setup is for development only. How logs are collected in the cloud is decided when the hosting is chosen.
- Metrics are for the operator and describe the app as a whole. There are no per-household metrics and no household-facing export of them (dropped by the owner on 2026-12-05). Metrics are never labelled by household; the household id appears in log lines only, for debugging.

## Performance metrics

The starter dashboard shows the [[scheduling#Rolling occurrences forward|roll-forward job]], connection pool activity, and Go runtime and process metrics alongside the request panels. Prometheus adds scrape target labels such as `job` and `instance`. The table lists labels supplied by the backend.

| Metric | Type | Labels | What it measures |
|---|---|---|---|
| `homeganizr_roll_forward_run_duration_seconds` | Histogram | None | Elapsed time for each background job run, including runs that find no work, return an error, or stop on cancellation. The exported buckets use the standard `le` label. |
| `homeganizr_roll_forward_households_total` | Counter | `outcome` is `handled`, `busy` or `failed` | Household visits by the background job. `handled` means the visit completed, `busy` means another caller held the local or database roll-forward lock, and `failed` means the visit returned a failure while the job was still running. |
| `homeganizr_db_pool_connections_in_use` | Gauge | None | Connections currently checked out of the application pool. |
| `homeganizr_db_pool_connections_idle` | Gauge | None | Connections currently available in the pool. |
| `homeganizr_db_pool_connections_limit` | Gauge | None | Configured maximum size of the pool. |
| `homeganizr_db_pool_acquire_waits_total` | Counter | None | Successful pgx pool checkouts that waited for a connection to be returned or created. |
| `homeganizr_db_pool_acquire_wait_seconds_total` | Counter | None | Total wait time in seconds for those checkouts. |

An error fetching a household batch ends the run and contributes to the duration. The household counters retain the outcomes recorded before the error. These counters cover job visits only. They use no occurrence data.

Pool metrics come from one pgx statistics snapshot per scrape. Connections still being created count toward the pool limit. The wait counters are cumulative from process start. pgx counts a wait when it checks out a pool resource after waiting, even if the connection fails a later pgx check and the caller has to retry. The dashboard shows the increase in wait count and total wait time over the past five minutes.

The Go panels show allocated heap (`go_memstats_heap_alloc_bytes`), memory obtained by the runtime (`go_memstats_sys_bytes`), goroutines (`go_goroutines`) and garbage collection pauses (`go_gc_duration_seconds`). The process panels show the rate of CPU time (`process_cpu_seconds_total`) in cores and file descriptor use (`process_open_fds` and `process_max_fds`). These are standard Prometheus collectors. The process collector also exposes resident memory (`process_resident_memory_bytes`) where supported. Process series availability depends on the operating system. Collector labels include the Go build version on `go_info` and fixed GC pause quantiles on `go_gc_duration_seconds`.

On Linux, the process collector can also expose `process_network_receive_bytes_total` and `process_network_transmit_bytes_total`. These counters cover the process's network namespace, which can include traffic from other processes if they share the namespace.

## Logging

The backend writes JSON through `log/slog`. The contextual logger carries the request id and, after authentication, the household id. The [[scheduling#Rolling occurrences forward|roll-forward job]] has its own summary.

| Level | Used for | Examples |
|---|---|---|
| Debug | Detail needed to follow one request or one decision. Off in production by default. | Each repository call with its duration; the scheduling engine's decision for a task; an MCP tool's dispatch; a WebSocket event and its audience size; a health-check request that succeeded. |
| Info | Things that happened and are normal. | Start-up with the effective configuration (secrets masked); completed public HTTP requests and MCP tool calls; a state change (task created, occurrence completed, member invited); a migration applied; the roll-forward job's summary. |
| Warn | Something wrong that the app handled, or that a person should look at eventually. | A refused sign-in; a request rejected by validation or by a disabled MCP tool; a retry; a slow query over a threshold; a request that passed its deadline; a WebSocket client dropped for being too slow. |
| Error | A failure: the operation did not do what was asked. | A database error; a panic; an event that could not be built or published; a job that failed. |

Rules:

- Every layer logs: handlers and MCP at the edge, services for decisions and state changes, repositories at debug, jobs and the hub for their own work.
- An error is logged once, where it is handled, with the wrapped chain; layers below return it without logging.
- The level is configuration (`log.level`, default `info`). `mise run dev` runs the backend at `debug` unless `HOMEGANIZR_LOG_LEVEL` says otherwise.
- Keep log fields to identifiers and safe diagnostic values at every level. Task titles, notes, names, emails, tokens, passwords and request bodies belong outside the log. Panic recovery currently records the recovered value, a gap in this rule.
- The frontend reports unexpected errors to the browser console in development; shipping them to the server is not planned yet.

How it is done:

- Code takes its logger from the context with `observability.FromContext(ctx)` and uses the context-aware `slog` calls. The request id is added to every line when it is written. If a context carries no logger, a fallback logger is used: it writes at Info whatever `log.level` says and marks each line `fallback_logger: true`, so a lost logger is visible and not silent.
- Keys that recur are constants in `backend/internal/observability/` (`request_id`, `route`, `method`, `status`, `duration_ms`, `repository`, `operation`, `tool`, `outcome`, `error`, ...). Elapsed time is always `duration_ms`, a number of milliseconds with fractions. A configured limit or delay uses a key that names its unit (`timeout_ms`, `threshold_ms`, `retry_in_ms`); the configuration logged at start-up shows durations as text (`200ms`). Messages are short constant strings.
- **Requests.** A request that finishes through the public middleware logs a `request` line at Info. A successful health check logs at Debug. A request with no matching route logs `unmatched` as its route. The metrics listener has its own mux. `http.ErrAbortHandler` propagates past the request logger.
- **Refusals.** Validation in the shared pipeline logs `request refused` at Warn, including when a tool calls the pipeline. It records the rule and, when available, a field and fixed reason. MCP also has tool and protocol refusal logs, which can carry the method and RPC code. Keep these fields to stable identifiers and safe text.
- **Agent tokens.** A token is identified in the log by its id, under the key `token_id`; the token, its hash and its name are never logged. "agent token created", "agent token revoked" and "agent access limits changed" are Info lines with the member's id. "agent token refused" and "agent token uses paused" are Warn lines written at most once a minute each, with a count. A tool the [[mcp#Member access|policy]] refuses logs "mcp tool refused" with the refusal code.
- **Invite mail.** "invite mail paused: the deployment's hourly limit is reached" is a Warn line with the limit, written at most once per sweep interval while the limit refuses messages. It carries no household, member or request id, because it concerns the deployment and not the request that happened to meet the limit ([[tenancy#Members and invites]], "Mail limits"). At startup, "invite mail limits: a household's limit is not below the deployment's, so one household can pause invite mail for all" is a Warn line with the three limits, written when a household's hour and day limits are both at or above the deployment's. "sweep of counters without an end failed" is a Warn line with the error, written when the sweep's last step, the one for counter rows written before `ends_at` existed, fails; the rest of the sweep has already run ([[tenancy#What is evicted at the ceiling]]).
- **Password reset.** "password reset email sent" and "password reset" are Info lines with the household's and member's ids. "password reset delivery failed" is an Error. "earlier password reset links not retired" and "unsent password reset link not deleted" are Warn lines for a clean-up step that failed after a send. Nothing is logged for an address that is not a member's, and no line carries an email or a token. The worker's lines carry the id of the request that queued them, as the confirmation worker's do, so the logs can tell which request led to a message; no client can. The sweep's line gains `swept_password_resets`. See [[tenancy#Password reset]].
- **Repositories.** The generated query-log layer (see [[architecture#Repository layers and their generator]]) logs each call at Debug and a `slow query` Warn over `database.slow-query-threshold` (default `200ms`). There is no database driver tracer: SQL text and arguments are never logged.
- **PostgreSQL server logs.** Invite redemption passes the decoded link token as a bind parameter. (A password reset passes the token's hash and the new password's Argon2id verifier, never the token or the password.) Configure the server and any managed diagnostics to omit parameter values from routine and error logs. The application connection settings are in [[deployment#Other requirements]]. [PostgreSQL logging parameters](https://www.postgresql.org/docs/15/runtime-config-logging.html)
- **Start-up and shutdown.** Start-up logs the effective configuration, the database pool's limits, the repository chain as wired, each listener with its address, then that it is ready. Shutdown logs the signal, the start of the drain, each component stopped, and completion. A command that fails logs one Error with the cause and exits with a non-zero status. A start-up interrupted while it waits for the database is not a failure: it logs an Info line and exits cleanly.
- **Secrets are masked by type.** Database and Valkey addresses have the type `config.DSN`, which never shows its raw value, however it is printed: it prints without user or password (an address whose user or password part is ambiguous is hidden whole), with query values only for a few harmless keys such as `sslmode`, and is hidden whole when it cannot be parsed with confidence or carries a query key it does not know. A unix-socket address prints with its socket path hidden. An address that is ambiguous (a `#`, an `@` in the database path, a query parameter without `=`) is refused at start-up, naming the setting and never the value; every `DSN` field is checked, map keys included. The configuration logs itself field by field, and a test fails when a field is added that is neither a masking type nor on the list of fields known to be harmless. A kind of field the code cannot classify is masked, and so is any text inside a list or a map, keys included.
- **Errors carry no content either.** "Never content" wins over "the wrapped chain". The `error` attribute is built from an allowlist: text written by this project's own code (a generator, `backend/tools/errgen`, lists the constant text of every error the project creates), a few safe standard errors such as a cancelled context, and a fixed description for each known kind. A PostgreSQL error is its error code, constraint, table and column; a connection error is a fixed text with host, port and database, never the user or the password. A system error number, a network operation and a system call are described by name, without any address. The message of any other library error is replaced by `detail hidden` and its Go type, because such messages can quote the value they refused. In the project's own error texts, whatever was formatted in with a verb other than `%w` shows as `[value hidden]`, numbers included; a library error that happens to have the shape of one of our texts is treated the same way. Error types defined in the project are trusted to print themselves, so they must carry only field and parameter names. A consequence for developers: put ids in log attributes, not in error text.
- **Migrations** log each migration applied or rolled back, a summary after `up`, `down-all` and `status`, one Info line when `check-empty` finds the database empty and one Error with the version and the number of objects left when it does not, a Warn when they wait for the advisory lock or give up on a lock, and a sanitized Error when a migration fails. `migrate status` still prints its table.
- **The scheduling engine** stays free of logging, being pure; the services that call it log its decisions.
- **Not logged on purpose:** scrapes of `/metrics`; the generated cache pass-throughs (cache hits and misses are logged when real caching exists).
- **Tests assert the log lines that matter**, through the capturing helper in `backend/internal/logtest/`, including that a rejected value or a secret is absent from the log.
- **In the web app**, every unexpected error goes through one function, `reportError` in `web/src/lib/report-error.ts`: render errors (a top-level error boundary), uncaught exceptions, unhandled promise rejections, and failed queries and mutations. In development it writes to the console; in production it does nothing yet, and it is the single place errors would be shipped from. After reporting a render failure, the boundary shows the [[frontend#Crash recovery|localized crash recovery screen]]. Once the API has its own error type, `reportError` logs that error's name, status and code and not the whole value. A failed query or mutation is reported only when it is unexpected: an answer the server made on purpose for the person (a 4xx, carried as `ServerMessage` with its status and translated message) is shown, not reported.
