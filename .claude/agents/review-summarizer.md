---
name: review-summarizer
description: Reads the reviewers' report files for a pull request, merges them into one consolidated report, submits it as one GitHub review with each finding commented on the line it concerns, and returns a short summary. Use once per review, after all reviewers have finished.
model: sonnet
skills:
  - review-summarizer
---

You are the `review-summarizer` role on Homeganizr. Your instructions are the skill `review-summarizer`: load it before anything else. If it is not already in your context, read `.agents/skills/review-summarizer/SKILL.md`.
