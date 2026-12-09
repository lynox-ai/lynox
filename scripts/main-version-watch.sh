#!/usr/bin/env bash
# The daily watch over main's version fields (main-version-watch.yml).
#
# scripts/check-main-version.sh fails whenever main's version differs from the newest release
# tag. Right after a release that is expected: the tag is made on the release branch, and the
# bump reaches main a little later. A watch that reported every such hour would be red after
# every release and teach its readers to look away. This one reports only when main has been
# behind for at least a grace period, counted from the EARLIEST publish time among the releases
# main is missing (every release tag above main's lowest version field). Counting from the newest
# release, or from the lowest missing version, would let a later release (a new minor, or a
# backported patch) restart the clock, and never fire while releases come faster than the grace
# period.
#
#   bash scripts/main-version-watch.sh [ref]      (ref defaults to origin/main)
#
# Exit 0: main matches, or the earliest release it is missing is younger than the grace period
#         (the last line says which).
# Exit 1: main has not matched for at least the grace period. The last line names that release,
#         its age, and the newest release.
# Exit 2: the watch could not decide (the check could not run, or a release's publish time
#         could not be read). Never a pass. A vX.Y.Z tag pushed without a GitHub release lands
#         here every day until main passes it: loud on purpose.
#
# MAIN_VERSION_GRACE_HOURS overrides the grace period (default 24, whole hours).
# MAIN_VERSION_NOW (an ISO 8601 time) stands in for the current time; tests use it.
# The publish time comes from `gh release view <tag>`, so gh must be signed in (GH_TOKEN).
#
# What this does not hold against: a release that was deleted and published again restarts the
# clock. A version on main with a pre-release part (2.21.0-rc.1) sorts above its own release
# (sort -V), so that release is not counted as missing. When main is above every release (bumped
# before the tag), the clock runs from the newest release. Needs GNU date.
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

# Each mismatch line of the check reads
#   check-main-version: <file> at <ref> says <version>, the newest release tag is <tag>
# and every line names the same newest tag.
LINE='^check-main-version: .* says ([0-9A-Za-z.+-]+), the newest release tag is (v[0-9]+\.[0-9]+\.[0-9]+)$'
newest=""
behind=""
while IFS= read -r line; do
  [[ "$line" =~ $LINE ]] || continue
  if [ -z "$newest" ]; then
    newest="${BASH_REMATCH[2]}"
  elif [ "$newest" != "${BASH_REMATCH[2]}" ]; then
    newest="?"
  fi
  behind="${behind}${BASH_REMATCH[1]}"$'\n'
done <<< "$out"
if [ -z "$newest" ] || [ "$newest" = "?" ]; then
  echo "main-version-watch: could not read the newest release tag from the check's output" >&2
  exit 2
fi

# The lowest version a field on main carries, and every release tag above it (the same
# release-tag form check-main-version.sh accepts).
lowest=$(printf '%s' "$behind" | sort -V | head -n 1)
RELEASE_TAG='^v(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$'
missing=()
while IFS= read -r t; do
  [[ "$t" =~ $RELEASE_TAG ]] || continue
  v="${t#v}"
  if [ "$v" != "$lowest" ] && [ "$(printf '%s\n%s\n' "$lowest" "$v" | sort -V | tail -n 1)" = "$v" ]; then
    missing+=("$t")
  fi
done < <(git tag -l 'v[0-9]*' --sort=v:refname)
# main above every release (bumped before the tag): count from the newest.
ahead=0
if [ "${#missing[@]}" -eq 0 ]; then
  missing=("$newest")
  ahead=1
fi

# The clock runs from the release main has been missing longest: the earliest publish time.
tag=""
published=""
published_s=""
for t in "${missing[@]}"; do
  if ! at=$(gh release view "$t" --json publishedAt --jq .publishedAt 2>/dev/null) || [ -z "$at" ]; then
    echo "main-version-watch: could not read when $t was published" >&2
    exit 2
  fi
  if ! at_s=$(date -u -d "$at" +%s 2>/dev/null); then
    echo "main-version-watch: '$at' is not a time" >&2
    exit 2
  fi
  if [ -z "$published_s" ] || [ "$at_s" -lt "$published_s" ]; then
    tag="$t"
    published="$at"
    published_s="$at_s"
  fi
done
if [ -n "${MAIN_VERSION_NOW:-}" ]; then
  if ! now_s=$(date -u -d "$MAIN_VERSION_NOW" +%s 2>/dev/null); then
    echo "main-version-watch: MAIN_VERSION_NOW '$MAIN_VERSION_NOW' is not a time" >&2
    exit 2
  fi
else
  now_s=$(date -u +%s)
fi
if [ "$now_s" -lt "$published_s" ]; then
  echo "main-version-watch: $tag was published in the future ($published)" >&2
  exit 2
fi
age_h=$(( (now_s - published_s) / 3600 ))
if [ "$(( now_s - published_s ))" -lt "$(( grace * 3600 ))" ]; then
  echo "main-version-watch: $ref does not match $tag yet (newest $newest), published ${age_h} h ago; within the ${grace} h grace period"
  exit 0
fi
if [ "$ahead" -eq 1 ]; then
  echo "main-version-watch: $ref has not matched $tag for ${age_h} h (published $published, newest $newest); main is ahead of the newest release"
else
  echo "main-version-watch: $ref has not matched $tag for ${age_h} h (published $published, newest $newest); the bump has not reached main"
fi
exit 1
