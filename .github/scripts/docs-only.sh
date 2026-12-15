#!/bin/sh
# Decides whether a change touches only documents and agent files.
#
# Reads the changed paths, one per line, on standard input (the output of `git diff --no-renames --name-only`: without --no-renames a
# file moved into docs/ is listed only under its new path and hides the code that left).
# Prints exactly one word on standard output: "docs-only" or "code". The reasons go to standard error.
#
# A deny-list of what counts as documentation, not an allow-list of code: the change is docs-only only if EVERY path is
#   docs/**, .claude/**, .agents/**, or AGENTS.md, README.md, CLAUDE.md at the repository root.
# Everything else is code: .github/**, .githooks/**, a new top-level folder, web/README.md, README.md.bak.
# It fails towards running everything: no paths at all, a path that git had to quote (odd characters), an absolute path
# or one with "..", all mean "code".
#
# Run it locally:  git diff --no-renames --name-only origin/main...HEAD | sh .github/scripts/docs-only.sh

total=0
while IFS= read -r path || [ -n "$path" ]; do
  total=$((total + 1))
  case $path in
    '' | '"'* | *'\'* | /* | ../* | */../* | */..)
      echo "code: unusual path: $path" >&2
      echo code
      exit 0
      ;;
    docs/?* | .claude/?* | .agents/?* | AGENTS.md | README.md | CLAUDE.md) ;;
    *)
      echo "code: $path" >&2
      echo code
      exit 0
      ;;
  esac
done

if [ "$total" -eq 0 ]; then
  echo "code: no changed files listed" >&2
  echo code
  exit 0
fi

echo "docs-only: all $total changed paths are documentation" >&2
echo docs-only
