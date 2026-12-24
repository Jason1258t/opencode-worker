#!/usr/bin/env bash
# Copy only the tracked runtime domain modules, never a project tree or symlink.
set -euo pipefail
[[ $# == 2 && -d "$1" && -d "$2" ]] || exit 78
source_dir=$1
destination=$2
[[ ! -L "$destination" && ! -L "$destination/src" && ! -L "$source_dir/src" ]] || exit 78
install -d -m 755 "$destination/src"
for domain in common delivery app providers tasks storage; do
  from="$source_dir/src/$domain"
  to="$destination/src/$domain"
  [[ -d "$from" && ! -L "$from" && ! -L "$to" ]] || exit 78
  install -d -m 755 "$to"
  for file in "$from/"*.mjs; do
    [[ -f "$file" && ! -L "$file" && ! -L "$to/$(basename -- "$file")" ]] || exit 78
    install -m 644 "$file" "$to/"
  done
done
# Root operator tools are installed by exact name, never the whole tools tree.
[[ -d "$source_dir/tools" && ! -L "$source_dir/tools" && ! -L "$destination/tools" ]] || exit 78
install -d -m 755 "$destination/tools"
for name in queue-route-audit.mjs queue-route-seed.mjs queue-origin-ledger.mjs origin-publish.mjs queue-successor-evidence.mjs queue-registered-successor.mjs queue-pre-registration-retire.mjs origin-policy-io.mjs queue-origin-policy.mjs engineering-pool-transition.mjs engineering-lifecycle.mjs nvidia-route-probe.mjs; do
  [[ -f "$source_dir/tools/$name" && ! -L "$source_dir/tools/$name" && ! -L "$destination/tools/$name" ]] || exit 78
  install -m 644 "$source_dir/tools/$name" "$destination/tools/$name"
done
# Opt-in provisioner unit templates are shipped but never enabled by update.
[[ -d "$source_dir/deploy/engineering-provisioner" && ! -L "$source_dir/deploy" && ! -L "$source_dir/deploy/engineering-provisioner" && ! -L "$destination/deploy" && ! -L "$destination/deploy/engineering-provisioner" ]] || exit 78
install -d -m 755 "$destination/deploy/engineering-provisioner"
for name in ocw-engineering-provisioner.service ocw-engineering-provisioner-preflight.service ocw-engineering-provisioner.timer ocw-engineering-lifecycle.service ocw-engineering-lifecycle@.service ocw-engineering-lifecycle.timer ocw-nvidia-route-probe.service; do
  [[ -f "$source_dir/deploy/engineering-provisioner/$name" && ! -L "$source_dir/deploy/engineering-provisioner/$name" && ! -L "$destination/deploy/engineering-provisioner/$name" ]] || exit 78
  install -m 644 "$source_dir/deploy/engineering-provisioner/$name" "$destination/deploy/engineering-provisioner/$name"
done
