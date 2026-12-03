#!/usr/bin/env bash
# seed-mirrors.sh <repo dir>: puts the @effect/ui tarballs that a repo installs from its .mirror folder
# in place before `bun install`, and checks each one against the repo's mirror.sha256.
#
# A flipped core member depends on @effect/ui through `file:.mirror/<name>.tgz`. The .mirror folder is
# gitignored, so a deploy clone never has it, and services-01 cannot download the private release.
# The tarballs come from a shared cache instead: $EFFECT_UI_CACHE/<version>/<name>, where <version> is
# the last dash part of the name (effect-ui-0.0.0-9a74c82.tgz -> 9a74c82). Default cache:
# /Users/Shared/effect-ui, which both services (observatory, mail) and services-admin (meal-planning,
# hue-control) can read.
#
# - A repo with no mirror.sha256 needs nothing, unless one of its own tracked package.json files
#   installs from .mirror. Then it fails, because nothing could check those tarballs, unless that
#   package's own folder has a tracked mirror.sha256 (a regular file) that lists each of its
#   file:.mirror/ tarballs. Such a folder is its own unit: it is seeded and checked below exactly
#   like a repo root. Nested repos (the core root's members) are not its files: each member gets
#   its own run.
# - A tarball missing from the cache falls back to the repo's `bun run mirror` (gh release download,
#   then shasum -c) only when gh is signed in. Otherwise it fails.
# - After the copy, `shasum -a 256 -c mirror.sha256` must pass in the repo, so a corrupt cache file
#   fails too.
# Every failure exits 1 with a message on stderr, before the install. The copy writes only into the
# gitignored .mirror folder.
set -euo pipefail

# seed <unit dir>: copies the unit's listed tarballs from the cache (or runs its bun run mirror), then
# checks them all with shasum -c. The same steps for a repo root and for a nested unit.
seed() {
  local dir="$1"
  local manifest="$1/mirror.sha256"
  missing=""
  while read -r hash path; do
    [ -n "${hash:-}" ] || continue
    name="$(basename "$path")"
    version="${name%.tgz}"
    version="${version##*-}"
    src="$cache/$version/$name"
    if [ -f "$src" ]; then
      mkdir -p "$dir/$(dirname "$path")"
      cp -f "$src" "$dir/$path"
    else
      missing="$missing $src"
    fi
  done <"$manifest"

  if [ -n "$missing" ]; then
    if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1 && grep -q '"mirror"' "$dir/package.json" 2>/dev/null; then
      echo "seed-mirrors: not in the cache:$missing. Running bun run mirror in $dir"
      (cd "$dir" && bun run mirror)
    else
      echo "error: not in the cache:$missing, and gh is not signed in to download it" >&2
      exit 1
    fi
  fi

  if ! (cd "$dir" && shasum -a 256 -c mirror.sha256); then
    echo "error: a tarball in $dir does not match its mirror.sha256" >&2
    exit 1
  fi
}

# local_unit <package.json> <mirror.sha256>: the folder is a self-contained unit. Every line of its
# manifest is "<64 hex>  .mirror/<name>" (or ./.mirror/<name>) with a plain file name, the manifest
# ends with a newline, and every file:.mirror dependency of the package is exactly .mirror/<name> or
# ./.mirror/<name> with a manifest line for that name. Names compare as plain strings, never as
# patterns.
local_unit() {
  local dep name
  [ -s "$2" ] && [ "$(tail -c 1 "$2" | od -An -c | tr -d ' ')" = '\n' ] || return 1
  awk 'NF != 2 || $1 !~ /^[0-9a-f]+$/ || length($1) != 64 { bad = 1 }
       { p = $2; sub(/^\.\//, "", p) }
       p !~ /^\.mirror\// { bad = 1 }
       { n = substr(p, 9); if (n == "" || index(n, "/") > 0 || n == "." || n == "..") bad = 1 }
       END { exit bad }' "$2" || return 1
  [ "$(grep -oE "file:[^\"']*\\.mirror/" "$1" | wc -l)" -eq "$(grep -oE '"file:[^"]*\.mirror/[^"]*"' "$1" | wc -l)" ] || return 1
  while IFS= read -r dep; do
    [ -n "$dep" ] || continue
    case "$dep" in
      '"file:./.mirror/'*) name="${dep#\"file:./.mirror/}" ;;
      '"file:.mirror/'*) name="${dep#\"file:.mirror/}" ;;
      *) return 1 ;;
    esac
    name="${name%\"}"
    case "$name" in ""|*/*|.|..) return 1 ;; esac
    awk -v want="$name" '{ p = $2; sub(/^\.\//, "", p) } p == ".mirror/" want { found = 1 } END { exit !found }' "$2" \
      || return 1
  done < <(grep -oE '"file:[^"]*\.mirror/[^"]*"' "$1")
}

dir="${1:?usage: seed-mirrors.sh <repo dir>}"
cache="${EFFECT_UI_CACHE:-/Users/Shared/effect-ui}"
manifest="$dir/mirror.sha256"

if [ ! -f "$manifest" ]; then
  # Only this repo's own tracked package.json files count. The core root holds its members as nested
  # repos, and each member is checked on its own run.
  git -C "$dir" rev-parse --git-dir >/dev/null 2>&1 || { echo "error: $dir is not a git checkout" >&2; exit 1; }
  user=""
  units=""
  while IFS= read -r -d '' file; do
    case "$file" in *$'\n'*) user="$dir/$file"; break ;; esac
    if grep -qsE '"file:[^"]*\.mirror/' "$dir/$file"; then
      nested="$(dirname "$file")/mirror.sha256"
      nested="${nested#./}"
      if [ "$(git -C "$dir" ls-files -z -- ":(literal)$nested" | tr -d '\0')" = "$nested" ] \
        && [ -f "$dir/$nested" ] && [ ! -L "$dir/$nested" ] && local_unit "$dir/$file" "$dir/$nested"; then
        units="$units$(dirname "$dir/$nested")"$'\n'
        continue
      fi
      user="$dir/$file"
      break
    fi
  done < <(git -C "$dir" ls-files -z -- 'package.json' '*/package.json')
  if [ -n "$user" ]; then
    echo "error: $user installs from .mirror, but $dir has no mirror.sha256 to check it" >&2
    exit 1
  fi
  while IFS= read -r unit; do
    [ -n "$unit" ] && seed "$unit"
  done < <(printf '%s' "$units" | sort -u)
  exit 0
fi

seed "$dir"

