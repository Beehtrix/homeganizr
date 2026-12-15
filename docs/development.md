---
title: Local development
tags:
  - architecture
---

# Local development

Status: Local tooling, isolated worktrees and the development tasks are in place.

Part of [[architecture]]. See [[workflow]] for the pull request process and [[deployment]] for operator setup.

## Local tooling

Nothing is installed globally on a developer's machine.

- **mise** pins and provides every language runtime and command-line tool (compiler, code generators, secret scanner), from a `mise.toml` at the repository root. It also holds the project's task commands.
- **Docker** runs every service the app depends on (the database first) through a compose file.

Follow the getting-started instructions in `README.md`. In a linked worktree, copy `.env.example` only if `.env` is absent, before running setup. Setup creates the managed block and prints the URLs to open.

- Migrations are embedded in the binary and applied with `homeganizr migrate up`. Two more commands exist for checks: `homeganizr migrate down-all` reverts every migration, however many there are and whether they are SQL or Go, and `homeganizr migrate check-empty` fails unless the version is zero and nothing the migrations made is left (tables, sequences, views, types, functions, extra schemas). Roles and grants are outside that check. The goose command-line tool is kept only for creating new migration files. Most migrations are SQL files in `backend/db/migrations`; one that must rewrite rows with a rule written in Go is a Go migration registered in `backend/internal/migrate`.
- The secret scan covers the working tree and the history reachable from `HEAD`, not every git ref, because local tooling keeps private refs that are never pushed.
- `mise.lock` pins tool versions and records checksums for downloaded tool artifacts where supported. CI actions are pinned to commit hashes.
- `mise run govulncheck` scans the backend Go module against the official Go vulnerability database and fails when the code reaches a known vulnerable symbol.
- Fonts are bundled with the app from npm packages; nothing is loaded from Google at runtime.
- Prettier is pinned in `web/package.json` and installed by `mise run setup:web`. Run `mise run fmt` to format `web/`. See [[frontend#Formatting]] for the files it covers.
- **Worktrees are independent.** Ports, the Compose project name and the URLs built from them come from variables: defaults in `mise.toml`, overrides in `.env`. In a linked git worktree, `worktree:env` (run by `mise run setup`) derives the project name from the folder plus a hash of the full path (`homeganizr-<folder>-<hash>`) and nine ports from blocks of ten, selected by hashing the path, skipping blocks that are busy or reserved in another worktree's `.env`, and keeps them across runs. The managed block sets the loopback metrics address from the assigned metrics port, so it takes precedence over an inherited address. The block records its path and owns its variables: a copied or damaged block is regenerated, and earlier assignments of those variables in `.env` are commented out. Tasks that run the worktree's own Compose services or use its ports refuse to run before `worktree:guard` confirms the block. The shared `obs:up` task exits in a linked worktree. The tool is `backend/tools/worktreeenv`. `mise run dev` starts Vite with a strict port in every checkout. The main checkout keeps the default ports. `mise run worktree:clean` removes a worktree's containers, network and volumes; `db:down` removes the current Compose project's containers and network and keeps its volumes.
- Tests that need PostgreSQL skip when none is reachable; run `mise run db:up` first. They also skip, with a reason saying to run `mise run db:up`, when the migration role does not exist yet (a database volume older than [[#Database roles|the role split]]). Any other failure to create a test database fails the test. CI starts a PostgreSQL service, and there (`CI=true`) no test skips for want of a database: a test that cannot reach it fails. `mise run test` lists skipped tests and their reasons; a plain `go test ./...` shows them only with `-v`. Each test creates its own database, owned and migrated by the migration role; see [[#Database roles]].
- `mise run test` runs the Go tests through gotestsum (`gotestsum --format pkgname -- ./...`), with the same `go test` flags and database settings as a plain `go test ./...`. To run a subset, call it directly from `backend/`, with `go test` arguments after the `--`: `gotestsum -- ./internal/schedule/... -run TestName`.
- CI runs the same task. There, gotestsum also writes a JUnit report and a JSON log (through `GOTESTSUM_JUNITFILE` and `GOTESTSUM_JSONFILE`, outside the checkout); the job summary shows the totals, any failed tests and the slowest tests, and the JUnit file is kept for 7 days as the `go-test-report` artifact.
- CI runs the cheap checks first and restores Go's caches from `main`; see [[workflow#Repository settings]]. It sets `GOFLAGS=-count=1` so that every test runs; a local run keeps Go's test cache.
- `mise run lint`, `mise run test` and `mise run setup` each run their parts in order and stop at the first failure. The parts can be run alone, and the CI jobs do so: `lint:go`, `lint:web`, `test:go`, `test:web`, and `setup:web` (the web dependencies only).
- The `lint:web` task checks Prettier formatting and runs ESLint and TypeScript. `mise run build` only bundles the web app (`npm --prefix web run build:bundle`). `npm --prefix web run build` still bundles and type-checks it.
- Go's module cache and npm's cache stay in their default locations in the home directory. They are caches, not installed tools.

## Browser tests and screenshots

Run `mise run e2e:install` to install the Playwright browser under `web/node_modules`, then `mise run e2e` to run the specs. The run first builds the backend into the ignored `bin/homeganizr-e2e`, every time, so the binary is never older than the source. Playwright starts that binary twice on free ports: once as the real backend, once with household creation closed. Start the specs through the task. Arguments after `--` go to `playwright test`, for example `mise run e2e -- --shard=1/6` for one sixth of the specs, as each CI shard does; a bare `npx playwright test` skips the build and uses whatever binary is there. The setup in `web/scripts/e2e.mjs` creates a scratch PostgreSQL database owned by the migration role, migrates it as that role, and assigns a separate Valkey database. The backend runs with the restricted application role. See [[#Database roles]]. The test run drops its scratch database afterward.

With `CI` set, a failed spec is retried once, its trace is recorded on the retry, and a blob report is written to the ignored `web/blob-report/` (the `e2e` workflow merges the shards' blobs into one report). Without it there are no retries and only the list output.

Some cases arrange data directly in the scratch database, such as past task dates needed for Still open. They connect as the bootstrap superuser, since row-level security would refuse the migration role. A trusted loopback proxy gives tests distinct network addresses so their rate limits are independent. The new-version spec builds the web app into a temporary folder and serves it alongside a backend with a different release version.

`mise run screenshots` captures screens at 375px and 1280px into the ignored `web/screenshots/` folder. It uses a scratch database and Mailpit, or an existing app supplied with `SCREENSHOT_URL`, `SCREENSHOT_EMAIL` and `SCREENSHOT_PASSWORD`. Scratch mode includes the confirmation screens.

## Database roles

The development database server has three roles, the same three the tests and CI use. [[tenancy#The roles in tests and development]] explains why the migration role is not a superuser.

| Role | Variables | Default name | Used for |
|---|---|---|---|
| Bootstrap superuser | `POSTGRES_USER`, `POSTGRES_PASSWORD` | `homeganizr` | Creating the other two roles and the databases. Test set-up that must look past row-level security. Never for migrations or the app. |
| Migration role | `POSTGRES_OWNER_USER`, `POSTGRES_OWNER_PASSWORD` | `homeganizr_owner` | Owns the database. `mise run migrate` and the tests' migrations run as it. |
| Application role | `POSTGRES_APP_USER`, `POSTGRES_APP_PASSWORD` | `homeganizr_app` | `mise run dev`, the browser tests' backend, and tests acting as the app. |

`mise.toml` builds three connection settings from them: `HOMEGANIZR_DATABASE_URL` (application role), `HOMEGANIZR_MIGRATE_DATABASE_URL` (migration role; the Go tests read the same setting, so they migrate as a deployment would) and `HOMEGANIZR_TEST_SUPERUSER_URL` (bootstrap, tests only). In a Go test, `testdb.New` returns a database owned by the migration role and `testdb.SuperuserURL` is the only way to the superuser.

`mise run db:up` runs two bootstrap steps as the superuser on every start. Both are safe to repeat, and a fresh volume runs the same two from the init script `ops/postgres/init/10-roles.sh`:

1. `db:role` creates the migration and application roles if they are missing (`ops/postgres/roles.sql`).
2. `db:handover` gives the development database, and what the superuser owns in its `public` schema, to the migration role, and re-points the policies that name the superuser (`ops/postgres/handover.sql`). It runs in one transaction and does nothing when there is nothing left to hand over.

Both files pin `search_path` to `pg_catalog, pg_temp`, so nothing created in `public` can run with the superuser's rights. Compose mounts the `ops/postgres` folder read-only in the database container, where the tasks read them.

| The handover | What |
|---|---|
| Moves | The database, and the `public` schema when the superuser owns it (on PostgreSQL 15 and later it follows the database's owner by itself). In `public`: tables (partitioned tables and partitions included), sequences, views, materialized views and foreign tables; functions, procedures and aggregates; enum, domain, range and standalone composite types. |
| Lets follow what they belong to | Indexes, TOAST tables, a table's own row type, array types, the multirange of a range type, and the sequences of serial and identity columns. |
| Leaves alone | Other schemas and databases, objects of any other role, objects that belong to an extension, default privileges, and rarer kinds of object, such as operators, casts, collations, text search objects, statistics, foreign servers, event triggers and publications; the file's header has the full list. The migrations create none of these. |

It stops with an error, and changes nothing, when it is not run by a superuser, when the migration role is missing or is itself a superuser or able to bypass row-level security, or when it has waited 5 seconds for a lock: close whatever holds a transaction open on the database and run `mise run db:up` again.

**A database volume created before this split** was migrated by the superuser. Run `mise run db:up` once: the data is kept and the ownership moves. Until then `mise run migrate` fails with a permission error. If your `.env` sets `HOMEGANIZR_MIGRATE_DATABASE_URL` itself, point it at the migration role.

## Local observability

`mise run dev` writes the backend's JSON log to the terminal at Debug by default. Set `HOMEGANIZR_LOG_LEVEL=info` for the usual deployment level.

The shared Grafana, Prometheus, Loki and Alloy stack runs from the main checkout. To read backend logs in Grafana, stop the host backend first so the container can bind port 8080. From the main checkout run:

```sh
mise run obs:up
docker compose --profile app up -d --build backend
```

Open <http://localhost:3000>, sign in with the development account (`admin` / `admin`), then select **Explore** and the Loki data source. The collector reads container logs from the main checkout. The backend container also defaults to Debug. See [[observability#Logging]] for log fields and levels.

## Development workflow

1. Change `api/openapi.yaml` first.
2. Run `mise run generate` to regenerate server code, MCP tools and client code.
3. Wire the generated code in handlers and in the frontend. Generated files are never edited.
4. CI regenerates and fails if the result differs from what is committed.

WebSocket event payloads are defined as schemas in the same OpenAPI document, so their types are generated on both sides as well.

Run `git blame --ignore-revs-file .git-blame-ignore-revs -- <path>` to trace lines back past the bulk Prettier reformat.

## Agent skills

Skills are instructions that agents load. One copy of each skill exists, in `.agents/skills/<name>/`, a folder that Codex and other providers read directly. Claude Code reads `.claude/skills/<name>`, which is a relative symlink to `../../.agents/skills/<name>`. Both the folders and the symlinks are committed. Three kinds of skill live there:

| Skill | Where it comes from |
|---|---|
| `orchestrator` | Written here and owned by the orchestrator ([[workflow#Agents]]). |
| One skill per role: `backend-dev`, `backend-reviewer`, `database-reviewer`, `design-reviewer`, `docs-checker`, `frontend-dev`, `frontend-reviewer`, `integrator`, `qa`, `review-summarizer`, `security-reviewer`, `translator` | Written here and owned by the orchestrator. Each holds the instructions of the role with the same name ([[workflow#Agents]]). The Claude file `.claude/agents/<role>.md` is thin: it names the role, the model (checked against the table in [[workflow#Models]]) and the tools, preloads the skill, and tells the agent to read `.agents/skills/<role>/SKILL.md` if the skill is not already in its context. A Codex brief names that file. |
| `simple-english` | A third-party skill from the public repository `AminBlg/SimpleEnglish` (MIT licence). The orchestrator applies its document rules to plans and briefs before it hands them to other agents (owner's decision, 2026-12-13). |

**Our own skills are written in place; third-party skills are installed and pinned.**

- **Our own skill.** Write `.agents/skills/<name>/SKILL.md` directly, and commit the symlink next to the others: `ln -s ../../.agents/skills/<name> .claude/skills/<name>`. The link is relative and points inside the repository, never at an absolute path or outside it. Do not install our own skills with the `skills` command.
- **A role skill's `description`** starts with "For an agent launched as the `<role>` role", so that a session that is not that role does not pick the skill up and start doing the role's work.
- **A third-party skill** is installed with the `skills` command and pinned in `skills-lock.json` at the repository root. The lock records the source repository, the exact commit and a hash of the installed files. The files themselves are committed too, so a clone needs no install step. The command puts the real files in `.agents/skills/<name>/` and the symlink in `.claude/skills/<name>`. The upstream licence text is kept beside the skill's folder, as `.agents/skills/simple-english.LICENSE`, outside the folder so that the lock's hash of the installed files still matches.
- **Windows** needs symlink support in git (`core.symlinks=true`, which on Windows needs Developer Mode or an elevated shell). Without it, git writes each link as a small text file, and Claude Code does not see the skills.

- **Restore from the lock:** `DISABLE_TELEMETRY=1 DO_NOT_TRACK=1 mise exec -- npx --yes skills install`. It fetches the commit that the lock records, never a newer one, and restores the same layout.
- **Add one:** `DISABLE_TELEMETRY=1 DO_NOT_TRACK=1 mise exec -- npx --yes skills add <owner>/<repo>@<full commit> --skill <name> --agent claude-code --agent codex -y`. Project scope is the default; never use the global flag.
- **Telemetry:** the command collects usage data unless both variables above are set. Set them on every call.

A skill is text that agents obey, so a third-party skill is untrusted until someone has read it. Before a new skill or an update is committed, the orchestrator reads every file of it at the pinned commit, as it would screen an outside pull request ([[workflow#Outside contributions]]), and only the skill itself is installed: no plugin, no hook, no output style. An update is a new commit in the lock and a diff to read. Do not run `skills update` without that review.

An outside pull request may not change `.agents/` or `.claude/`: both steer agents, so the rules check names them as protected paths ([[workflow#Outside contributions]]).

## Secrets

- Keep real secrets in local configuration or in the deployment's secret store. The tracked `.env.example` holds placeholders. See [[architecture#Go conventions]] for flags, environment variables and config files.
- Gitleaks scans staged changes in the pre-commit hook. `mise run secrets` scans the working tree and history reachable from `HEAD`, and CI runs that task.
- `mise run setup` enables the pre-commit hook. GitHub push protection runs on push. The CI scan checks what reached the repository.
- Development defaults (`homeganizr`, `homeganizr_owner` and `homeganizr_app` for PostgreSQL, `admin`/`admin` for Grafana) are accepted by the owner for local tools. CI uses passwords of the same kind for its throwaway database. Compose publishes development ports on loopback. The host-run backend defaults to `:8080`. Use separate credentials for [[deployment]].
