#!/usr/bin/env bash
# The release a release-candidate image belongs to (release-rc.yml): the X.Y.Z of a branch
# `release/X.Y.Z`, checked against the published releases reachable from HEAD.
#   rc-version.sh <file with published release tags> <branch name>   → prints X.Y.Z
# The workflow appends `-rc.<N>` (N: the first number the registry does not hold yet).
#
# The control plane orders an rc tag by semver against its floors and lets it run on its test
# instances (staging only, pro image-floor.ts `isRcTag`). So the version has to follow from the
# branch's history, the same rule as scripts/canary-version.sh: X.Y.Z must be the NEXT release
# after the highest published release reachable from HEAD — its patch, minor or major step.
# A branch `release/9.0.0` cut from a 2.21 history is refused, and so is `release/2.21.0` once
# v2.21.0 is reachable (an rc of a release that already exists would sort below it).
#
# What this does not hold against: whoever can push a `release/**` branch can change this script
# or the workflow; whoever can publish a release decides what counts as one. That is the release
# path's own trust, as for canary-version.sh. A tag only counts if it is a published release
# (not a draft, not a prerelease), read from the file given as $1, one tag per line.
# Exit: 0 and the version on stdout; 1 refused (reason on stderr); 2 usage.
set -euo pipefail

released="${1:-}"
branch="${2:-}"
if [ -z "$released" ] || [ ! -r "$released" ] || [ -z "$branch" ]; then
  echo "rc-version: usage: rc-version.sh <published-releases-file> <branch>" >&2
  exit 2
fi

# Each part without a leading zero and at most six digits, so the arithmetic cannot overflow.
PART='(0|[1-9][0-9]{0,5})'
BRANCH_RE="^release/${PART}\.${PART}\.${PART}\$"
RELEASE_TAG="^v${PART}\.${PART}\.${PART}\$"

if ! [[ "$branch" =~ $BRANCH_RE ]]; then
  printf 'rc-version: %q is not release/<x.y.z>; no rc image\n' "$branch" >&2
  exit 1
fi
want="${BASH_REMATCH[1]}.${BASH_REMATCH[2]}.${BASH_REMATCH[3]}"

best=""
while IFS= read -r tag; do
  [[ "$tag" =~ $RELEASE_TAG ]] || continue
  grep -qxF -- "$tag" "$released" || continue
  best="$tag"
  break
done < <(git tag --merged HEAD --list 'v*' --sort=-v:refname)

if [ -z "$best" ]; then
  echo "rc-version: no published release is reachable from HEAD; cannot tell which release comes next" >&2
  exit 1
fi

[[ "$best" =~ $RELEASE_TAG ]]
ma=${BASH_REMATCH[1]}; mi=${BASH_REMATCH[2]}; pa=${BASH_REMATCH[3]}
next_patch="${ma}.${mi}.$((pa + 1))"
next_minor="${ma}.$((mi + 1)).0"
next_major="$((ma + 1)).0.0"

case "$want" in
  "$next_patch"|"$next_minor"|"$next_major") printf '%s\n' "$want" ;;
  *)
    echo "rc-version: release/${want} does not follow ${best} (reachable from HEAD); the next release is ${next_patch}, ${next_minor} or ${next_major}" >&2
    exit 1 ;;
esac
