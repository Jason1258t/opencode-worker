#!/usr/bin/env bash
set -euo pipefail
pack="${1:?Укажите отдельную рабочую копию Pack}"
test "$(git -C "$pack" rev-parse HEAD)" = 6d9f857afa955925a78ec2ffb8b132c119f58c2b
image='docker.io/library/node@sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f'
case "$(docker version --format '{{.Server.Arch}}')" in
  amd64) arch=x64; digest=66c939505a2f03124afbe472501be419ab12c41458563ae09932c8bc6aa5072e ;;
  arm64) arch=arm64; digest=503b9673ef2d38ff0ac9253388b9eb51a239d7d11af2fc8388d9872e0a67bba2 ;;
  *) exit 1 ;;
esac
archive="${2:-${RUNNER_TEMP:?}/opencode-linux-$arch.tar.gz}"
if [[ -z "${2:-}" ]]; then
  curl --proto '=https' --proto-redir '=https' --fail --location --silent --show-error \
    -o "$archive" "https://github.com/anomalyco/opencode/releases/download/v2.6.6/opencode-linux-$arch.tar.gz"
fi
printf '%s  %s\n' "$digest" "$archive" | shasum -a 256 -c -
{ git archive --prefix=worker/ HEAD; git -C "$pack" archive --prefix=pack/ HEAD; gzip -dc "$archive"; } |
  docker run --rm --init -i --network none --read-only --cap-drop ALL --cap-add SETUID --cap-add SETGID \
    --security-opt no-new-privileges --pids-limit 256 --memory 2g --cpus 2 \
    --tmpfs /tmp:rw,nosuid,nodev,noexec,size=256m,mode=1777 \
    --tmpfs /opt/fixture:rw,nosuid,nodev,exec,size=768m,mode=755 \
    -e OCW_PACK_DEV_MODULE=/opt/fixture/pack/pack-server/lib/dev.mjs -e OCW_ORDINARY_DISPOSABLE=1 -e OCW_ORDINARY_CASE=opencode \
    "$image" sh -ec 'cd /opt/fixture; tar --ignore-zeros --no-same-owner -xf -; node --test worker/test/ordinary-evidence-pack-proof.mjs'
