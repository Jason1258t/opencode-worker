#!/usr/bin/env bash
# Copy only the tracked runtime domain modules, never a project tree or symlink.
set -euo pipefail
[[ $# == 2 && -d "$1" && -d "$2" ]] || exit 78
source_dir=$1
destination=$2
[[ ! -L "$destination" && ! -L "$destination/src" && ! -L "$source_dir/src" ]] || exit 78
install -d -m 755 "$destination/src"
for domain in common delivery app; do
  from="$source_dir/src/$domain"
  to="$destination/src/$domain"
  [[ -d "$from" && ! -L "$from" && ! -L "$to" ]] || exit 78
  install -d -m 755 "$to"
  for file in "$from/"*.mjs; do
    [[ -f "$file" && ! -L "$file" && ! -L "$to/$(basename -- "$file")" ]] || exit 78
    install -m 644 "$file" "$to/"
  done
done
