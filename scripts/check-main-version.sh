#!/usr/bin/env bash
# Whether the version fields at a ref equal the newest release tag.
#
# A release is tagged on its release branch, and the version bump has to reach main after the
# tag; otherwise builds from main keep reporting an older version than the release they contain.
# Run this after that bump is merged:
#   bash scripts/check-main-version.sh origin/main
# It reads `version` from package.json and packages/web-ui/package.json at the ref (default HEAD)
# and compares both with the newest plain release tag (vX.Y.Z; a tag with a pre-release part such
# as -rc.1 is not a release). Exit 0: both match. Exit 1: a field differs (each one is named).
# Exit 2: the check could not run — no release tag, a field that could not be read, a ref that
# starts with "-", no git repository here, or git or python3 missing.
#
# What this does not hold against: a bare vX.Y.Z tag pushed by hand counts as a release here.
# Fetch the tags first (`git fetch --tags`), or the newest one may be missing.
set -euo pipefail
export LC_ALL=C
ref="${1:-HEAD}"
case "$ref" in
  -*) echo "check-main-version: not a ref: '$ref'" >&2; exit 2 ;;
esac
if ! command -v git >/dev/null 2>&1; then
  echo "check-main-version: git is needed" >&2
  exit 2
fi
if ! git rev-parse --git-dir >/dev/null 2>&1; then
  echo "check-main-version: not inside a git repository" >&2
  exit 2
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "check-main-version: python3 is needed to read the package files" >&2
  exit 2
fi
RELEASE_TAG='^v(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$'
newest=""
while IFS= read -r tag; do
  if [[ "$tag" =~ $RELEASE_TAG ]]; then newest="$tag"; break; fi
done < <(git tag -l 'v[0-9]*' --sort=-v:refname)
if [ -z "$newest" ]; then
  echo "check-main-version: no release tag (vX.Y.Z) in this repository" >&2
  exit 2
fi
want="${newest#v}"
fail=0
for f in package.json packages/web-ui/package.json; do
  if ! raw=$(git cat-file blob "$ref:$f" 2>/dev/null); then
    echo "check-main-version: $f is not readable at $ref" >&2
    exit 2
  fi
  if ! got=$(printf '%s' "$raw" | python3 -I -c 'import json, re, sys; v = json.load(sys.stdin).get("version"); sys.stdout.write(v if isinstance(v, str) and re.fullmatch(r"[0-9A-Za-z.+-]{1,64}", v) else "")' 2>/dev/null) || [ -z "$got" ]; then
    echo "check-main-version: $f at $ref has no readable version" >&2
    exit 2
  fi
  if [ "$got" != "$want" ]; then
    echo "check-main-version: $f at $ref says $got, the newest release tag is $newest"
    fail=1
  fi
done
[ "$fail" -eq 0 ] && echo "check-main-version: $ref matches $newest"
exit "$fail"
