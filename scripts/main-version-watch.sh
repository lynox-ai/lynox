#!/usr/bin/env bash
# The daily watch over main's version fields (main-version-watch.yml).
#
# scripts/check-main-version.sh fails whenever main's version differs from the newest release
# tag. Right after a release that is expected: the tag is made on the release branch, and the
# bump reaches main a little later. A watch that reported every such hour would be red after
# every release and teach its readers to look away. This one reports only when main has been
# behind for at least a grace period, counted from when the FIRST release main is missing was
# published: the oldest release tag above main's version. Counting from the newest release
# instead would restart the clock with every release, and never fire while releases come
# faster than the grace period.
#
#   bash scripts/main-version-watch.sh [ref]      (ref defaults to origin/main)
#
# Exit 0: main matches, or the first release it is missing is younger than the grace period
#         (the last line says which).
# Exit 1: main has not matched for at least the grace period. The last line names the first
#         release main is missing, its age, and the newest release.
# Exit 2: the watch could not decide (the check could not run, or a release's publish time
#         could not be read). Never a pass.
#
# MAIN_VERSION_GRACE_HOURS overrides the grace period (default 24, whole hours).
# MAIN_VERSION_NOW (an ISO 8601 time) stands in for the current time; tests use it.
# The publish time comes from `gh release view <tag>`, so gh must be signed in (GH_TOKEN).
#
# What this does not hold against: a release that was deleted and published again restarts the
# clock. A version on main with a pre-release part (2.21.0-rc.1) is not ordered below its
# release here; the watch then counts from the newest release. Needs GNU date.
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

# The lowest version a field on main carries, and the first release tag above it (the same
# release-tag form check-main-version.sh accepts).
lowest=$(printf '%s' "$behind" | sort -V | head -n 1)
RELEASE_TAG='^v(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$'
tag=""
while IFS= read -r t; do
  [[ "$t" =~ $RELEASE_TAG ]] || continue
  v="${t#v}"
  if [ "$v" != "$lowest" ] && [ "$(printf '%s\n%s\n' "$lowest" "$v" | sort -V | tail -n 1)" = "$v" ]; then
    tag="$t"
    break
  fi
done < <(git tag -l 'v[0-9]*' --sort=v:refname)
# main ahead of every release, or a version this ordering cannot place: count from the newest.
[ -n "$tag" ] || tag="$newest"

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
if [ "$now_s" -lt "$published_s" ]; then
  echo "main-version-watch: $tag was published in the future ($published)" >&2
  exit 2
fi
age_h=$(( (now_s - published_s) / 3600 ))
if [ "$(( now_s - published_s ))" -lt "$(( grace * 3600 ))" ]; then
  echo "main-version-watch: $ref does not match $tag yet (newest $newest), published ${age_h} h ago; within the ${grace} h grace period"
  exit 0
fi
echo "main-version-watch: $ref has not matched $tag for ${age_h} h (published $published, newest $newest); the bump has not reached main"
exit 1
