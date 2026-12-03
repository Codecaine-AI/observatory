#!/usr/bin/env bash
# seed-mirrors.sh <repo dir>: seeds and verifies .mirror tarballs before bun install.
#
# The repo root and each folder with its own tracked mirror.sha256 get a separate
# check. Every tracked package.json that installs from .mirror needs a manifest in
# its folder or at the repo root. Nested git repos get their own run from deploy.sh.
#
# The shared cache is $EFFECT_UI_CACHE/<version>/<name>, where the version is
# the last dash-separated part of the tarball name, before .tgz. The default cache
# is /Users/Shared/effect-ui, readable by services and services-admin.
# If a tarball is missing, the unit can fall back to bun run mirror when gh is
# signed in and the unit has a mirror script. Every unit must pass shasum -a 256 -c
# in its own directory. An error is reported on stderr and stops the install.
set -euo pipefail

fail() {
  echo "error: $*" >&2
  exit 1
}

dir="${1:-}"
[ -n "$dir" ] || fail "usage: seed-mirrors.sh <repo dir>"
cache="${EFFECT_UI_CACHE:-/Users/Shared/effect-ui}"

has_mirror_script() {
  if [ "$1" = "$dir" ]; then
    grep -q '"mirror"' "$1/package.json" 2>/dev/null
  else
    bun -e 'process.exit(typeof (await Bun.file(process.argv[1]).json()).scripts?.mirror === "string" ? 0 : 1)' \
      "$1/package.json" >/dev/null 2>&1
  fi
}

seed_unit() {
  local unit="$1" missing="" hash path name version src
  [ -f "$unit/mirror.sha256" ] || fail "$unit is missing its tracked mirror.sha256"

  while read -r hash path || [ -n "${hash:-}" ]; do
    [ -n "${hash:-}" ] || continue
    name="$(basename "$path")"
    version="${name%.tgz}"
    version="${version##*-}"
    src="$cache/$version/$name"
    if [ -f "$src" ]; then
      mkdir -p "$unit/$(dirname "$path")" && cp -f "$src" "$unit/$path" \
        || fail "could not copy $src into $unit"
    else
      missing="$missing $src"
    fi
  done <"$unit/mirror.sha256" || fail "could not read $unit/mirror.sha256"

  if [ -n "$missing" ]; then
    if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1 && has_mirror_script "$unit"; then
      echo "seed-mirrors: not in the cache:$missing. Running bun run mirror in $unit"
      (cd "$unit" && bun run mirror) || fail "bun run mirror failed in $unit"
    else
      if [ "$unit" = "$dir" ]; then
        fail "not in the cache:$missing, and gh is not signed in to download it"
      fi
      fail "not in the cache:$missing. $unit needs a mirror script and gh sign-in to download it"
    fi
  fi

  (cd "$unit" && shasum -a 256 -c mirror.sha256) \
    || fail "a tarball in $unit does not match its mirror.sha256"
}

git -C "$dir" rev-parse --git-dir >/dev/null 2>&1 || fail "$dir is not a git checkout"
if [ -f "$dir/mirror.sha256" ]; then
  seed_unit "$dir"
fi

# Git lists only this checkout's files. NUL delimiters preserve names with spaces.
{ git -C "$dir" ls-files -z -- 'package.json' '*/package.json' '*/mirror.sha256' \
    || fail "could not list tracked files in $dir"; } |
  while IFS= read -r -d '' file; do
    case "$file" in
      */mirror.sha256)
        seed_unit "$dir/${file%/*}" </dev/null
        ;;
      *)
        if [ ! -f "$dir/mirror.sha256" ] && grep -qsE '"file:[^"]*\.mirror/' "$dir/$file"; then
          folder="$(dirname "$file")"
          if ! git -C "$dir" ls-files --error-unmatch -- ":(literal)$folder/mirror.sha256" >/dev/null 2>&1; then
            fail "$dir/$file installs from .mirror, but $dir has no mirror.sha256 to check it"
          fi
        fi
        ;;
    esac
  done
