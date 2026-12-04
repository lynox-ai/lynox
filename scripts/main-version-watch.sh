#!/usr/bin/env bash
# The daily watch over main's version fields (main-version-watch.yml).
#
# scripts/check-main-version.sh fails whenever main's version differs from the newest release
# tag. Right after a release that is expected: the tag is made on the release branch, and the
# bump reaches main a little later. A watch that reported every such hour would be red after
# every release and teach its readers to look away. This one reports only when main has been
# behind for longer than a grace period, measured from when the newest release was published.
#
#   bash scripts/main-version-watch.sh [ref]      (ref defaults to origin/main)
#
# Exit 0: main matches, or it differs and the newest release is younger than the grace period
#         (the last line says which, and how many hours are left).
# Exit 1: main has differed for at least the grace period. The last line names the release
#         and its age.
# Exit 2: the watch could not decide (the check could not run, or the release's publish time
#         could not be read). Never a pass.
#
# MAIN_VERSION_GRACE_HOURS overrides the grace period (default 24, whole hours).
# MAIN_VERSION_NOW (an ISO 8601 time) stands in for the current time; tests use it.
# The publish time comes from `gh release view <tag>`, so gh must be signed in (GH_TOKEN).
#
# What this does not hold against: a release that was published, then deleted and published
# again restarts the clock.
set -euo pipefail
export LC_ALL=C
here="$(cd "$(dirname "$0")" && pwd)"
ref="${1:-origin/main}"
grace="${MAIN_VERSION_GRACE_HOURS:-24}"
if ! [[ "$grace" =~ ^(0|[1-9][0-9]{0,3})$ ]]; then
  echo "main-version-watch: MAIN_VERSION_GRACE_HOURS must be a whole number of hours, got '$grace'" >&2
  exit 2
fi

set +e
out=$(bash "$here/check-main-version.sh" "$ref" 2>&1)
rc=$?
set -e
printf '%s\n' "$out"
case "$rc" in
  0) echo "main-version-watch: $ref matches the newest release"; exit 0 ;;
  1) ;;
  *) echo "main-version-watch: the check could not run (exit $rc)" >&2; exit 2 ;;
esac

# The check names the tag in every mismatch line; all lines name the same one.
tags=$(printf '%s\n' "$out" | sed -n 's/^check-main-version: .*, the newest release tag is \(v[0-9][0-9.]*\)$/\1/p' | sort -u)
if [ "$(printf '%s\n' "$tags" | grep -c .)" -ne 1 ]; then
  echo "main-version-watch: could not read the newest release tag from the check's output" >&2
  exit 2
fi
tag="$tags"

if ! published=$(gh release view "$tag" --json publishedAt --jq .publishedAt 2>/dev/null) || [ -z "$published" ]; then
  echo "main-version-watch: could not read when $tag was published" >&2
  exit 2
fi
if ! published_s=$(date -u -d "$published" +%s 2>/dev/null); then
  echo "main-version-watch: '$published' is not a time" >&2
  exit 2
fi
if [ -n "${MAIN_VERSION_NOW:-}" ]; then
  if ! now_s=$(date -u -d "$MAIN_VERSION_NOW" +%s 2>/dev/null); then
    echo "main-version-watch: MAIN_VERSION_NOW '$MAIN_VERSION_NOW' is not a time" >&2
    exit 2
  fi
else
  now_s=$(date -u +%s)
fi
age_h=$(( (now_s - published_s) / 3600 ))
if [ "$now_s" -lt "$published_s" ]; then
  echo "main-version-watch: $tag was published in the future ($published)" >&2
  exit 2
fi
if [ "$(( now_s - published_s ))" -lt "$(( grace * 3600 ))" ]; then
  echo "main-version-watch: $ref is behind $tag, published ${age_h} h ago; within the ${grace} h grace period"
  exit 0
fi
echo "main-version-watch: $ref has been behind $tag for ${age_h} h (published $published); the bump has not reached main"
exit 1
