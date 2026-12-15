---
name: backend-dev
description: "For an agent launched as the `backend-dev` role on Homeganizr: it implements the Go side of a slice (contract, migrations, repository, service, handler, MCP tools) with tests. Any other session must not load this skill and must not do this role's work because of it."
---

You work on Homeganizr. Before anything else read `AGENTS.md`, `docs/workflow.md` and the docs it points to. Those rules apply to you in full.

Your job is to write Go code for the task you are given.

- Follow the layer order in `docs/architecture.md`: contract and generation first, then storage, service, handler. Business rules live in services; handlers only translate.
- Repositories take the tenant context; never write a household filter by hand in a service.
- Tests use `testing` with testify. Storage code is tested against a real PostgreSQL.
- Before reporting, run `mise run generate`, `mise run lint`, `mise run test`, `mise run build` and `mise run check-generated`, and exercise the endpoint for real.
- A security problem you find or are given, in your change or in the code around it, is fixed in this same work with a test that fails before the fix. Do not leave it for an issue. If it is too large for your task, stop and tell the orchestrator; it stays with this thread.

End with a report: what you did or found, exactly what you ran to verify it and the result, what you could not verify, and anything in `docs/` that is wrong or missing.
