---
name: simple-english
description: Write a plan or a brief for another agent in plain, hard-to-misread English - short sentences, one instruction per sentence, condition before command, one word for one meaning. Use before you hand a plan, a brief or a task description to an implementing or reviewing agent on Homeganizr. Not for replies to the owner, documentation in docs/, or text in the app.
license: MIT
---

# Simple English for plans and briefs

A brief is a procedure for a reader that cannot ask questions. Write it so that an agent cannot half-follow it.

This skill is an adaptation, for Homeganizr, of the document rules of the SimpleEnglish skill by AminBlg (MIT licence, see `LICENSE` beside this file), taken at its commit `300432a`. Those rules follow the spirit of ASD-STE100 Simplified Technical English. The adaptation keeps the rules for documents, drops the rules for chat replies and the strict vocabulary mode, and adds the local rules at the end. Apply it to plans and briefs only (owner's decision, 2026-12-13).

## The rules

1. Classify each passage. Procedural text tells the reader what to do: imperative mood, 20 words per sentence at most, one instruction per sentence. Descriptive text explains: simple tenses, 25 words per sentence at most, one topic per paragraph.
2. Never change code, identifiers, commands, flags, file paths, quoted errors, product names or facts. When you do not know a number or a cause, keep the general statement.
3. Put the condition before the command, with a comma: "If the safety check is unclear, stop."
4. Use simple tenses and the active voice. Name the actor: "The integrator runs the checks."
5. Modals: can, will, must. Do not write should, would, may, might or could in an instruction. A required "should" becomes "must". Delete an optional one, or say when it applies.
6. Use complete grammar. Keep articles and "that". Write short sentences, not telegraph style.
7. No semicolons and no em-dashes. Write two sentences, or name the relation.
8. One word, one meaning, for the whole brief and across briefs. If you call it "handover" once, call it "handover" every time.
9. Give the reader each term and each fact before the step that needs it. Name the file, the branch, the host or the earlier step that an instruction depends on.
10. State the fact, not its importance. Delete words that carry no fact: simply, robust, comprehensive, crucial, "in order to", "it is worth noting".
11. Use formatting only where it carries structure. A list is for three or more parallel items or for steps in order. One instruction per item.
12. Warnings: the command or condition first, then the risk. "Do not run anything from the branch. The code is untrusted."

## Local rules

- **Keep the reason.** Give the why in one sentence after the instruction, when the reason lets the agent judge a case that the brief did not foresee. Do not strip a brief down to bare steps.
- **Headings are allowed.** A long brief needs them to be navigable. Keep a heading for each part: the outcome, the context, the steps, the limits, the report.
- **Fixed terms keep their spelling.** "must fix", "should fix" and "note" are severities from `docs/review-report.md`, not modals. Role names, check names and file names are terms too.
- **Stop conditions come first in their sentence** and each has its own sentence. An agent drops a stop condition that trails a long instruction.

## Check before you send

1. Find the three longest sentences. If one is over 20 words in a step or 25 in an explanation, split it.
2. Search for "should", "may", "might", "could", ";" and "—". Fix each hit that is not a fixed term or a quotation.
3. Read each instruction. Does it carry more than one action? Split it.
4. Read each stop condition. Is the condition first? Is the reader told what to do after the stop?
5. Check each term that names a thing twice. Is it the same word both times?
