# Homeganizr documentation

Status: The vault includes the product specification, the current technical notes and the team's workflow.

This folder is an [Obsidian](https://obsidian.md) vault: open `docs/` as a vault to browse it with backlinks and the graph. Obsidian comes first (owner's decision, 2026-12-06): links between documents are Obsidian wikilinks, which GitHub shows as plain text. The Mermaid diagrams render in both.

| Document | What it answers |
|---|---|
| [[product\|Product specification]] | What the app does, the scheduling rules, the screens. |
| [[design-brief\|Design brief]] | The arcade look, its tokens and its constraints. |
| [[architecture\|Architecture]] | Requirements, backend layers, stack and repository layout. |
| [[tenancy\|Household data and tenancy]] | Database isolation, rooms, sessions, password reset and invites. |
| [[scheduling\|Scheduling and storage]] | Task transactions, the scheduling engine and the roll-forward job. |
| [[frontend\|Frontend architecture]] | Theming, query state and screen behaviour. |
| [[live-updates\|Live updates over WebSocket]] | Event delivery, connection lifetime and reconnects. |
| [[mcp\|Model Context Protocol]] | Generated tools and the shared request pipeline. |
| [[observability\|Observability]] | Operator metrics and the logging standard. |
| [[translations\|Translations]] | Language selection, formatting and catalogue checks. |
| [[development\|Local development]] | Tooling, worktrees, tests, agent skills and secrets. |
| [[workflow\|How work is organised]] | Vertical slices, one pull request per slice, agent roles, order of work. |
| [[review-report\|Review report template]] | The format every reviewing agent must use. |
| [[deployment\|Deployment]] | What an operator must prepare. |

Rules for this vault:

- **Write for someone exploring** (owner's request, 2026-12-06). The vault is meant to be read and wandered through by people, in Obsidian's graph view and through backlinks, not only searched by agents.
- **Link.** When a document mentions something another document defines, link to that document. Links are what the graph and the backlinks pane are made of; a document nothing links to is invisible there. Use wikilinks, and point at the section when you mean a section: `[[product#Miss policy]]`, or `[[product#Miss policy|the miss policy]]` to choose the words shown. Inside a table, write the bar as `\|`. Where a rule would otherwise be repeated in a second document, embed it with `![[product#Miss policy]]` so it is written once. Renaming a heading breaks the links to it: rename in Obsidian, which updates them, or search for the old name. Files outside this folder (`AGENTS.md`, `README.md`, the role files) are not in the vault and are named by path.
- **Draw.** When a flow, a sequence or a set of states is easier to see than to read, add a Mermaid diagram (a fenced `mermaid` block). It renders in Obsidian and on GitHub. Keep the rule in prose or a table next to it: the text decides, the diagram illustrates, and when they disagree the text wins and the diagram is fixed.
- **Keep diagrams small.** One idea per diagram, about a dozen boxes at most, labels in the same words as the text. No colours that carry meaning: they do not survive themes.
- **One topic per document, when a document grows.** A new topic that stands on its own gets its own file, a row in the table above, and links to and from the documents it relates to. Small linked documents make a useful graph; one long document makes a single dot.
- Every document starts with a status line saying what is built and what is only planned.
- The orchestrator is the only writer. Everyone else reports what needs to change.
- The vault tracks shared settings in `.obsidian/app.json` and core plugin choices in `.obsidian/core-plugins.json`. Workspace layout, appearance and cache files are local.
