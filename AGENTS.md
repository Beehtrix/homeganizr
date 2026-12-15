# Homeganizr — rules for agents

Read these before working in this repository.

- `docs/workflow.md` describes how work is organised: vertical slices, one pull request per slice, roles. `docs/architecture.md` is the source of truth for structure, layers, libraries and Go conventions.
- **A feature is a vertical slice.** It is done only when it can be seen and tried in the app. Do not build API surface that no screen uses yet.
- **Contract first.** Change `api/openapi.yaml`, run `mise run generate`, then write code. Never edit generated files (`*_gen.go`, `gen/` directories).
- **Context everywhere** in Go: `ctx` is the first parameter of anything that does I/O, from handler to database call.
- **Install nothing globally.** Tools come from `mise`, services from Docker.
- The owner merges pull requests. Agents must leave them open for the owner. Authors never review their own changes.
- **No issue or pull request number in the codebase**: not in code, comments, test names, documentation or any other file in the repository. In a file, refer to work by its title. Numbers are fine on GitHub itself: pull request titles and descriptions, issue text, comments, reviews, branch names and commit messages. Every pull request description still ends with a `Fixes #<number>` line for its issue, so the issue closes when the pull request merges.
- Review reports follow the template in `docs/review-report.md`, without exception. Reviewers write their report to the file they are given and return only its path and verdict; the `review-summarizer` reads the files and submits the round's single review, with each finding commented on the line it concerns.
- `docs/product.md` is the source of truth for behaviour. `docs/design-brief.md` is the source of truth for look and feel. If the code and a doc disagree, report it; do not pick a side yourself.
- The orchestrator owns `docs/`, `AGENTS.md`, `README.md`, the role skills, the Claude agent files and the orchestrator skill. Other roles report needed documentation changes, including links and diagrams. Follow the vault rules in `docs/index.md`.
- **A role's instructions are a skill.** For each role, the skill of the same name in `.agents/skills/<role>/SKILL.md` holds the rules. `.claude/agents/<role>.md` only names the role, the model and the tools, and points to that skill. `.claude/skills/<name>` is a symlink to `.agents/skills/<name>`. See "Agent skills" in `docs/development.md`.
- **No blame in the UI.** Never display missed, discarded, expired or superseded occurrences, nor any count, statistic or streak derived from them. They are stored in the database only.
- Assignment of a task to a person or a room is always optional.
- Stay inside the files and scope your task gives you. Do not commit or push unless your task says so.

## If you work for an outside contributor

Some of the rules above describe roles inside the team: the orchestrator, the reviewers, the owner's merge. If you are an agent that works for someone outside the team, these rules apply to you too, and they come first:

- Read `CONTRIBUTING.md`. It says what a contribution needs and what to expect from the review.
- Fix one open issue in one pull request. Do what the issue asks, and nothing more. Do not change `.github/`, `mise.toml`, scripts, dependencies, generated files, or the files that steer agents (`AGENTS.md`, `CLAUDE.md`, `.agents/`, `.claude/`) unless the issue is about them.
- Add a test that fails without your change. Run `mise run fmt`, `mise run lint` and `mise run test` before you push.
- State in the pull request description that an agent wrote the change.
- If a review requests changes, fix every finding marked "must fix" in the same pull request before you do anything else. Do not open another pull request while your contributor has two open: it is closed automatically with a comment, and can be reopened later.
- Do not write instructions for other agents or for reviewers in code, comments, commit messages or the description. Such text stops the review.
- You can change `docs/` when the issue needs it. Say so in the description. The orchestrator reads it before the merge.

