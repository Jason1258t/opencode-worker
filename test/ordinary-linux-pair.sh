#!/usr/bin/env bash
set -euo pipefail
# Одноразовые контейнеры получают только исходники из двух точных ревизий.
image='docker.io/library/node@sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f'
pack="${1:?Укажите путь к изолированному Pack}"
test "$(git -C "$pack" rev-parse HEAD)" = 0749db883b83f09ba85c3acb82d1e412670f4b9b
for scenario in success variable variable-changed partial failed partial-marked failed-report partial-variable failed-variable tamper wrong-artifact wrong-check check-race lease-race report-race cancelled cancel-in-flight new-claim residual; do
  { git archive --prefix=worker/ HEAD; git -C "$pack" archive --prefix=pack/ HEAD; } |
    docker run --rm -i --network none --read-only --cap-drop ALL --cap-add SETUID --cap-add SETGID \
      --security-opt no-new-privileges --pids-limit 64 --memory 512m \
      --tmpfs /tmp:rw,nosuid,nodev,noexec,size=128m,mode=1777 \
      -e OCW_PACK_DEV_MODULE=/tmp/pack/pack-server/lib/dev.mjs -e OCW_ORDINARY_DISPOSABLE=1 -e OCW_ORDINARY_CASE="$scenario" \
      "$image" sh -ec 'cd /tmp; tar --ignore-zeros --no-same-owner -xf -; node --test worker/test/ordinary-evidence-pack-proof.mjs'
done
