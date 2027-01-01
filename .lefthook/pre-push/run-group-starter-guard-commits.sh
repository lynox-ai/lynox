#!/bin/bash
# The lines this push adds to the engine's source, read for a starter (a timer, a listener, a
# background loop) that says nothing about the run group. The CI step in the required
# public-repo-guard job runs the same guard, but only after the push; this hook finds a missing
# `run-group-starter:` marker before the commit is published and before a CI round is spent on it.
# A push with hooks switched off (`--no-verify`) is not read here; the CI step still refuses the
# merge.
#
# WHAT is pushed — one `<base> <tip>` range per pushed ref — comes from pushed-ranges.sh, shared
# with the other range hooks. A refusal there is exit 2 here, with its reason.
#
# The guard reads the NET change of a range, like the CI step does, but the ranges differ: CI reads
# the whole pull request (merge base to head), this hook only what the push adds (for a ref the
# remote has, from the remote's sha). The verdict does not add up over pushes: a later push that
# only deletes a marker, or moves a marked starter without it, reads clean here and is refused by
# CI. The hook is a preflight that catches the common case early; the CI step is the gate.
#
# A range whose commits change nothing in sum (an empty commit, a file added and removed again) has
# nothing to read; the guard calls that "could not check", so this hook passes it by with a line
# instead of refusing the push.
#
# Before any `$(…)`: a closed stdin would be taken over by the first command substitution's pipe,
# and pushed-ranges.sh would wait on it forever instead of refusing (see the check there).
if { exec 3<&0; } 2>/dev/null; then exec 3<&-; else
  echo "run-group-starter-guard-commits: stdin is closed, so what this push transfers is unknown." >&2; exit 2
fi
cd "$(git rev-parse --show-toplevel)" || exit 2
ranges=$(bash .lefthook/pre-push/pushed-ranges.sh run-group-starter-guard-commits "${1-}") || exit $?
while read -r base tip; do
  [ -n "$base" ] || continue  # no line at all: the push only deletes refs
  if git diff --quiet --no-ext-diff --no-textconv "$base" "$tip" 2>/dev/null; then
    echo "run-group-starter-guard-commits: ${base:0:10}..${tip:0:10} changes nothing in sum, nothing to read." >&2
    continue
  fi
  node scripts/run-group-starter-guard.mjs "$base" "$tip" || exit $?
done <<<"$ranges"
exit 0
