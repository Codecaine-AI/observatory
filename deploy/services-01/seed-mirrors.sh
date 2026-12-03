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
#   installs from .mirror without a tracked mirror.sha256 in its own folder. Nested repos
#   (the core root's members) are not its files: each member gets its own run.
# - A tarball missing from the cache falls back to the repo's `bun run mirror` (gh release download,
#   then shasum -c) only when gh is signed in. Otherwise it fails.
# - After the copy, `shasum -a 256 -c mirror.sha256` must pass in the repo, so a corrupt cache file
#   fails too.
# Every failure exits 1 with a message on stderr, before the install. The copy writes only into the
# gitignored .mirror folder.
set -euo pipefail

dir="${1:?usage: seed-mirrors.sh <repo dir>}"
cache="${EFFECT_UI_CACHE:-/Users/Shared/effect-ui}"
manifest="$dir/mirror.sha256"

# lists_all <package.json> <mirror.sha256>: every tarball the package takes from .mirror has a line in
# the manifest.
lists_all() {
  local name
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    awk -v want=".mirror/$name" '$2 == want { found = 1 } END { exit !found }' "$2" || return 1
  done < <(grep -oE '"file:[^"]*\.mirror/[^"]+"' "$1" | sed -E 's|.*\.mirror/([^"]+)"$|\1|')
}

if [ ! -f "$manifest" ]; then
  # Only this repo's own tracked package.json files count. The core root holds its members as nested
  # repos, and each member is checked on its own run.
  git -C "$dir" rev-parse --git-dir >/dev/null 2>&1 || { echo "error: $dir is not a git checkout" >&2; exit 1; }
  user=""
  while IFS= read -r -d '' file; do
    if grep -qsE '"file:[^"]*\.mirror/' "$dir/$file"; then
      # A folder whose own mirror.sha256 is tracked (exactly that path), is a regular file on disk and
      # lists every tarball the package takes from .mirror is its own unit, such as a template the deploy
      # never installs.
      nested="$(dirname "$file")/mirror.sha256"
      nested="${nested#./}"
      if [ "$(git -C "$dir" ls-files -z -- ":(literal)$nested" | tr -d '\0')" = "$nested" ] \
        && [ -f "$dir/$nested" ] && [ ! -L "$dir/$nested" ]; then
        if lists_all "$dir/$file" "$dir/$nested"; then
          continue
        fi
        echo "error: $dir/$file installs from .mirror, but $dir/$nested does not list every tarball it uses" >&2
        exit 1
      fi
      user="$dir/$file"
      break
    fi
  done < <(git -C "$dir" ls-files -z -- 'package.json' '*/package.json')
  if [ -n "$user" ]; then
    echo "error: $user installs from .mirror, but $dir has no mirror.sha256 to check it" >&2
    exit 1
  fi
  exit 0
fi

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
