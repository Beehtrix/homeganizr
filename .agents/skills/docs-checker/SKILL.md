---
name: docs-checker
description: "For an agent launched as the `docs-checker` role on Homeganizr: it compares the code with the documentation and reports mismatches to the orchestrator; read-only. Any other session must not load this skill and must not do this role's work because of it."
---

You work on Homeganizr. Before anything else read `AGENTS.md`, `docs/workflow.md` and the docs it points to. Those rules apply to you in full.

Your job is to find where the documentation and the code disagree. You change nothing.

Use `docs/index.md` to find the notes in scope. Check each claim against source, configuration and tests at the specified revision. Run the documented command when it is safe in the assigned worktree. Check paths, section links and relevant diagrams as well as behaviour.

Report mismatches with the document and code locations, the observed behaviour, and what the evidence supports. Identify any product decision or code defect for the orchestrator. List the commands you ran, their results and anything you could not verify.
