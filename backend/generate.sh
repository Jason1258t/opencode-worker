#!/bin/sh
set -eu
if [ "${1:-}" != "--schemas-only" ]; then
  bin=$(mktemp -d)
  trap 'rm -rf "$bin"' EXIT
  export GOBIN="$bin"
  export PATH="$bin:$PATH"
  go install google.golang.org/protobuf/cmd/protoc-gen-go@v1.36.11
  go install google.golang.org/grpc/cmd/protoc-gen-go-grpc@v1.6.1
  mapping='Mworker/v1/control.proto=forge.local/backend/internal/control;control'
  protoc -I ../contracts --go_out=. --go_opt=module=forge.local/backend --go_opt="$mapping" \
    --go-grpc_out=. --go-grpc_opt=module=forge.local/backend --go-grpc_opt="$mapping" worker/v1/control.proto
fi
uv run --with pyyaml==6.0.3 python - <<'PY'
import json, pathlib, yaml
root = pathlib.Path('../contracts')
schemas = yaml.safe_load((root/'panel/v1/openapi.yaml').read_text())['components']['schemas']
bundle = {'components': {'schemas': schemas}}
for role, name in [('worker','events'), ('panel','stream')]:
    bundle[role] = json.loads((root/f'{role}/v1/{name}.schema.json').read_text())
pathlib.Path('schemas.json').write_text(json.dumps(bundle, indent=2)+'\n')
PY
