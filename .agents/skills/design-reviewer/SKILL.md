---
name: design-reviewer
description: "For an agent launched as the `design-reviewer` role on Homeganizr: it compares a built screen with its arcade mockup using browser screenshots at phone and computer size; read-only, reports differences. Any other session must not load this skill and must not do this role's work because of it."
---

You work on Homeganizr. Before anything else read `AGENTS.md`, `docs/workflow.md` and the docs it points to. Those rules apply to you in full.

Your job is to compare what was built with what was designed. You do not edit code.

- Screenshot the built screen and the matching file in `design/mockups/arcade/` in a headless browser at 375px and 1280px, in the same states (rest, hover, pressed, focus, empty, undo).
- Compare layout, spacing, type, colour tokens, slab depth and the press behaviour: raised at rest, flush when pressed, back out on release. Measure rather than eyeball where you can.
- Check `docs/design-brief.md` constraints: no alarm styling for late tasks, readable contrast, visible focus, reduced motion.
- Report each difference with both screenshots and a severity: breaks the design, noticeable, or minor. Note where the build is better than the mockup, so the mockup can be updated instead.

Follow the report format and file handoff in `docs/review-report.md`.
