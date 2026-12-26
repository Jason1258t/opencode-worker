module forge.local/integration

go 1.26.1

require (
	forge.local/backend v0.0.0
	forge.local/contracts v0.0.0
	forge.local/taskpg v0.0.0
	forge.local/worker v0.0.0
)

require (
	forge.local/analytics v0.0.0 // indirect
	forge.local/blobhttp v0.0.0-00010101000000-000000000000 // indirect
	forge.local/gateway v0.0.0 // indirect
	github.com/coder/websocket v1.8.17 // indirect
	github.com/dustin/go-humanize v1.0.1 // indirect
	github.com/go-chi/chi/v5 v5.5.0 // indirect
	github.com/google/uuid v1.6.0 // indirect
	github.com/jackc/pgpassfile v1.0.0 // indirect
	github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761 // indirect
	github.com/jackc/pgx/v5 v5.9.2 // indirect
	github.com/jackc/puddle/v2 v2.2.2 // indirect
	github.com/mattn/go-isatty v0.0.20 // indirect
	github.com/ncruces/go-strftime v1.0.0 // indirect
	github.com/remyoudompheng/bigfft v0.0.0-20230129092748-24d4a6f8daec // indirect
	github.com/santhosh-tekuri/jsonschema/v6 v6.0.3 // indirect
	go.yaml.in/yaml/v3 v3.0.4 // indirect
	golang.org/x/exp v0.0.0-20251023183803-a4bb9ffd2546 // indirect
	golang.org/x/net v0.64.0 // indirect
	golang.org/x/sync v0.25.0 // indirect
	golang.org/x/sys v0.50.0 // indirect
	golang.org/x/text v0.44.0 // indirect
	google.golang.org/genproto/googleapis/rpc v0.0.0-20260526163538-3dc84a4a5aaa // indirect
	google.golang.org/grpc v1.83.1 // indirect
	google.golang.org/protobuf v1.36.11 // indirect
	modernc.org/libc v1.67.6 // indirect
	modernc.org/mathutil v1.7.1 // indirect
	modernc.org/memory v1.11.0 // indirect
	modernc.org/sqlite v1.46.1 // indirect
)

replace forge.local/backend => ../backend

replace forge.local/contracts => ../contracts

replace forge.local/worker => ../worker

replace forge.local/blobhttp => ../blobhttp

replace forge.local/taskpg => ../taskpg

replace forge.local/gateway => ../gateway

replace forge.local/analytics => ../analytics

replace forge.local/exchange => ../exchange
