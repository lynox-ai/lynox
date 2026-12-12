#!/usr/bin/env bash
# The release a release-candidate image belongs to (release-rc.yml), from a branch
# `release/X.Y.Z` and the published releases:
#   rc-version.sh <file with published release tags> <branch name>   → prints the rc's x.y.z
# The workflow appends `-rc.<N>` (N: the first number the registry does not hold yet).
#
# The control plane orders an rc tag by semver against its floors and lets it run on its test
# instances (staging only, pro image-floor.ts `isRcTag`). So the version has to follow from the
# branch's history, the same rule as scripts/canary-version.sh, never from package.json. With B the
# highest published release reachable from HEAD:
#   - B on another line: the branch prepares X.Y.Z, which must be B's next minor or major step (a
#     next patch is on B's own line, the case below).
#   - the branch is exactly release/X.Y.0 and B is on its line X.Y: the line has shipped already and
#     the branch carries a hotfix (patches stay on release/X.Y.0): the rc is B's
#     next patch. Once a line has shipped, release/X.Y.0 is its ONLY rc source: a branch
#     release/X.Y.<k+1> would compute the same version, and two runs on different branches are not
#     serialized, so they would race for the same rc number. Such a branch is refused.
#   - anything else (B on another line above X.Y.Z, no B) is refused.
# And no published release may lie above B and at or below the rc's version: an rc sorts above
# every floor below it, so it has to contain them. A patch released from another branch after this
# branch was cut (v2.21.2 on release/2.21.0 while release/2.22.0 runs) is above B because it is not
# reachable, and has to be merged in first. Releases below B are not checked: older ones were
# squash-merged into main without their tag commit (v2.17.1 to v2.20.0 are not reachable from main),
# and B being reachable stands for them.
#
# What this does not hold against: whoever can push a `release/**` branch can change this script
# or the workflow; whoever can publish a release or move a tag decides what counts as one. That is
# the release path's own trust, as for canary-version.sh. A tag only counts if it is a published
# release (not a draft, not a prerelease), read from the file given as $1, one tag per line.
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
wma=${BASH_REMATCH[1]}; wmi=${BASH_REMATCH[2]}; wpa=${BASH_REMATCH[3]}
want="${wma}.${wmi}.${wpa}"

# a <= b as versions (each part compared as a number)
le() { [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -n 1)" = "$1" ]; }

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

if [ "$ma.$mi" = "$wma.$wmi" ]; then
  if [ "$wpa" != 0 ]; then
    echo "rc-version: line ${ma}.${mi} has shipped (${best}); its rcs come from release/${ma}.${mi}.0 only" >&2
    exit 1
  fi
  version="$next_patch"          # the line has shipped: a hotfix on it
else
  case "$want" in
    "$next_minor"|"$next_major") version="$want" ;;
    *)
      echo "rc-version: release/${want} does not follow ${best} (reachable from HEAD); a new line is release/${next_minor} or release/${next_major}, a patch is built on release/${ma}.${mi}.0" >&2
      exit 1 ;;
  esac
fi

# No published release between B (exclusive) and the rc's version (inclusive).
while IFS= read -r tag; do
  [[ "$tag" =~ $RELEASE_TAG ]] || continue
  [ "$tag" != "$best" ] && le "${best#v}" "${tag#v}" && le "${tag#v}" "$version" || continue
  echo "rc-version: ${tag} is published, above ${best} and not above ${version}, but not reachable from HEAD; merge it in first" >&2
  exit 1
done < "$released"

printf '%s\n' "$version"
