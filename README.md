<img src="assets/icon.svg" width="64" height="64" alt="">

# homeganizr

A web app for running a house: household tasks with flexible scheduling, and no blame.

Members can create or join a household, manage rooms and members, and schedule and act on tasks from Now and Upcoming. Tasks can be one-off or repeat after completion or on a calendar. All tasks is still a placeholder. The full screen inventory and planned features are in the [product specification](docs/product.md#screens-in-v1).

## Getting started

You need Git with Git LFS, [mise](https://mise.jdx.dev) and Docker. Start Docker before running the setup below. mise provides the pinned runtimes and project tools.

```sh
mise install
if [ ! -e .env ]; then cp .env.example .env; fi
mise run setup
mise run db:up
mise run migrate
mise run dev
```

`mise run db:up` starts PostgreSQL, Valkey and Mailpit. In the main checkout, open the app at <http://localhost:5173> and the Mailpit inbox at <http://localhost:8025>. The backend listens on port 8080. In a linked worktree, use the URLs printed by setup. That task writes the worktree's Compose project and port settings to `.env`, so copy the example first and keep the generated file afterward.

### Common tasks

| Task | What it does |
|---|---|
| `mise run generate` | Regenerates API types, MCP tools, typed SQL, repository wrappers and the other generated files. |
| `mise run test` | Runs the backend tests through gotestsum (one line per package, failures grouped at the end), then the web tests. |
| `mise run lint`, `mise run build` | Checks and builds the Go backend and React app. Lint includes TypeScript checking; build does not. |
| `mise run check-generated` | Fails if generated code is out of step with its sources. |
| `mise run secrets` | Scans the working tree and history reachable from `HEAD`. The hook enabled by setup scans staged changes. |
| `mise run e2e:install`, `mise run e2e` | Installs the test browser inside the project, then runs the browser tests against a real database and backend (needs Docker). |
| `mise run obs:up` | Starts the shared development observability stack from the main checkout. |
| `mise run db:down` | Removes this checkout's Compose containers and network. Keeps their data volumes. |

See [Local development](docs/development.md) for worktree isolation, browser tests and Grafana. See [Architecture](docs/architecture.md#go-conventions) for backend configuration.

## Documentation

The `docs/` folder is an Obsidian vault and plain Markdown; start at [docs/index.md](docs/index.md).

- [Product specification](docs/product.md) — what the app does and the scheduling rules.
- [Design brief](docs/design-brief.md) — the retro neon direction and its constraints.
- [Architecture](docs/architecture.md) — requirements, layers, stack and links to the technical notes.
- [Deployment](docs/deployment.md) — what an operator must prepare, starting with the two database users.
- [How work is organised](docs/workflow.md) — vertical slices, one pull request per slice, agent roles.
- [Review report template](docs/review-report.md) — the format every reviewing agent must use.
- [Rules for agents](AGENTS.md) — what any agent working here must follow.
- [Contributing](CONTRIBUTING.md) — what a contribution needs, AI-written ones included, and what to expect from the review.

## Layout

| Path | Contents |
|---|---|
| `api/` | The OpenAPI contract. Every change starts here. |
| `backend/` | The Go server. |
| `web/` | The React app. |
| `ops/` | Configuration for the observability services. |
| `docs/` | Product and design documentation. |
| `design/mockups/` | Static HTML mockups, one folder per design direction. |
| `assets/` | Project icon. |

## Licence

[MIT](LICENSE).

Created in [T3 Code](https://t3.codes).
