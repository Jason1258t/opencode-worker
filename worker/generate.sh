#!/bin/sh
set -eu
cd "$(dirname "$0")"
export GOBIN="$(mktemp -d)"
trap 'rm -rf "$GOBIN"' EXIT
go install google.golang.org/protobuf/cmd/protoc-gen-go@v1.36.11
go install google.golang.org/grpc/cmd/protoc-gen-go-grpc@v1.6.1
opts=module=forge.local/worker,Mworker/v1/control.proto=forge.local/worker/internal/control
PATH="$GOBIN:$PATH" protoc -I../contracts --go_out=. --go_opt="$opts" --go-grpc_out=. --go-grpc_opt="$opts" worker/v1/control.proto
cp ../contracts/worker/v1/config.schema.json ../contracts/worker/v1/local.yaml config/
