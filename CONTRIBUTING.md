# Contributing to Homeganizr

Thank you for wanting to help. This page says what we ask of a contribution and what you can expect from us.

## Contributions made with AI are welcome

You can use an AI coding agent to write a contribution, or let one write all of it. We do the same. Two things are asked in return:

- **Say so.** State in the pull request description that an agent wrote or helped to write it.
- **You answer for it.** The person who opens the pull request reads it first, and replies to the review.

If you are an agent, read the section "If you work for an outside contributor" in [`AGENTS.md`](AGENTS.md) before you start.

## Before you open a pull request

1. **Work from an issue.** Pick an open issue, or open one and wait for an answer before you write code. One pull request fixes one issue. It does what the issue asks, and nothing more.
2. **Read the rules.** [`AGENTS.md`](AGENTS.md) is the short list. [`docs/architecture.md`](docs/architecture.md) describes the structure and the conventions. [`docs/product.md`](docs/product.md) is the source of truth for behaviour. [`docs/development.md`](docs/development.md) says how to run the project: tools come from `mise`, services from Docker.
3. **Bring a test that fails without your change.** A fix without one is sent back.
4. **Run the checks.** `mise run fmt`, `mise run lint` and `mise run test` must pass. The API contract comes first: change `api/openapi.yaml`, run `mise run generate`, then write code. Do not edit generated files.
5. **Keep numbers out of files.** No issue or pull request number in code, comments, test names or documentation. They are fine in the pull request title and description. End the description with `Fixes #<number>` for the issue.

## What to expect from us

- **An automated check comments first.** Within minutes, one comment lists which of the rules on this page your pull request meets and which it does not, and it is updated on each push or edit. It does not run your code, and a person on the team reviews the pull request afterwards.
- **Your code is read before it is run.** Every contribution is checked for text addressed to our own agents, and for changes that do not belong to the fix, before any review starts.
- **The other checks wait for the owner.** GitHub holds the test runs of an outside pull request until the owner approves them, on each push.
- **The review arrives on the lines.** You get one review for each round, with each finding as a comment on the line it concerns. A finding marked "must fix" blocks the merge.
- **You make the fixes.** We do not push to your branch, and we do not redo your fix in a pull request of our own.
- **The owner merges.**

## Finish before you start again

- **At most two open pull requests for each contributor.** A pull request that you open while two others are open is closed automatically. It gets one comment that names the two to finish first. This is not a verdict on your change. When fewer than two others are open, reopen it, and the automated check runs again. If GitHub shows you no "Reopen" button, open a new pull request from the same branch.
- **Answer the findings, not only the easy ones.** A push that rebases and formats, and leaves the findings open, gets the same review again.
- **A pull request that goes quiet is closed.** When changes are requested and no push or reply comes, we post a reminder after 7 days. After 14 days we close the pull request, with thanks. You can open it again when you have the changes.

## If you cannot open a pull request

At times the repository accepts new pull requests from collaborators only. If GitHub refuses yours, comment on the issue that you want to fix. Say what you plan to change. We will answer there.

## Licence

Homeganizr is under the MIT licence. Your contribution is under the same licence.
