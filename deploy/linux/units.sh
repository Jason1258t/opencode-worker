#!/bin/bash
# Render units into a new directory. No installation, privileges or secrets.
set -eu
[ "$#" = 2 ] && [[ $2 =~ ^[a-z_][a-z0-9_-]*$ ]] || { echo "usage: $0 NEW_DIRECTORY SSH_USER" >&2; exit 2; }
mkdir "$1"
cd "$1"
u=forge-spirits
b=/opt/$u/bin
h=/var/lib/$u
c=/etc/$u
cat >forge-spirits-panel.socket <<EOF
[Socket]
ListenStream=/run/forge-spirits-panel.sock
SocketMode=0600
SocketUser=$2
RemoveOnStop=yes

[Install]
WantedBy=sockets.target
EOF
unit(){
cat >"forge-spirits-$1.service" <<EOF
[Unit]
Description=Forge Spirits $1
$2

[Service]
User=$u
WorkingDirectory=$h
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=yes
$3
ExecStart=$b/$4
Restart=on-failure
RestartSec=10
TimeoutStopSec=45

[Install]
WantedBy=multi-user.target
EOF
}
unit broker "" "" "nats-server -c $c/nats.conf"
unit panel "Requires=forge-spirits-panel.socket
After=forge-spirits-panel.socket" "EnvironmentFile=$c/providers.env" "forge-backend-shared -local-user -panel-systemd -static-dir /opt/$u/ui -listen 127.0.0.1:19090 -data-dir $h/data -init-project site -project-root $h/repo -worker home -grpc 127.0.0.1:19101 -events 127.0.0.1:19102 -ca $c/ca.pem -cert $c/server.pem -key $c/server.key -client-cert $c/worker.pem -connections $h/profiles.db -analytics $h/analytics.json -office-dir $h/office -office-roster $c/roster.json -office-project site -worker-profile $c/worker.yaml"
unit office "Wants=forge-spirits-broker.service
After=forge-spirits-broker.service" "EnvironmentFile=$c/broker.env" "forge-dispatch -worker $c/worker.yaml -policy $c/dispatch.json -roster $c/roster.json -dir $h/office"
unit worker "After=forge-spirits-panel.service forge-spirits-office.service" "EnvironmentFile=$c/providers.env
Environment=FS_CONFIG=$c/worker.yaml" "forge-spirits serve"

# Additional units must be explicitly installed and enabled by the operator.
unit research "Wants=forge-spirits-broker.service
After=forge-spirits-broker.service" "EnvironmentFile=$c/broker.env" "forge-researchd -dir $h/office -roster $c/research-roster.json -plan $c/plan.json -project site"

if [[ -n ${FS_ACCESS_HOST:-} || -n ${FS_ACCESS_NODE:-} ]]; then
  [[ ${FS_ACCESS_HOST:-} =~ ^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net:[1-9][0-9]{0,4}$ && ${FS_ACCESS_NODE:-} =~ ^n[a-zA-Z0-9]{5,64}$ ]] || { echo "invalid access configuration" >&2; exit 2; }
  cat >forge-spirits-access.socket <<'SOCKET'
[Socket]
ListenStream=/run/forge-spirits-access.sock
SocketMode=0600
SocketUser=root
Service=forge-spirits-panel.service
RemoveOnStop=yes

[Install]
WantedBy=sockets.target
SOCKET
  mkdir forge-spirits-panel.service.d
  start=$(grep '^ExecStart=' forge-spirits-panel.service)
  cat >forge-spirits-panel.service.d/10-access.conf <<EOF
[Unit]
Requires=forge-spirits-access.socket
After=forge-spirits-access.socket
[Service]
Sockets=forge-spirits-panel.socket forge-spirits-access.socket
ExecStart=
$start -access-host $FS_ACCESS_HOST -access-node $FS_ACCESS_NODE
EOF
fi

if [[ ${FS_ENABLE_PROJECTS:-0} == 1 ]]; then
  for component in panel worker office; do
    dir=forge-spirits-$component.service.d
    mkdir -p "$dir"
    cat >"$dir/20-projects.conf" <<EOF
[Service]
Environment=FS_PROJECTS_DIR=$h/projects
EOF
    if [[ $component == panel ]]; then
      echo "Environment=FS_REPOSITORY_POLICY=$c/repositories.json" >>"$dir/20-projects.conf"
    fi
  done
fi

if [[ ${FS_ENABLE_GITHUB:-0} == 1 ]]; then
  [[ ${FS_ENABLE_PROJECTS:-0} == 1 ]] || { echo "GitHub requires projects" >&2; exit 2; }
  for component in panel office; do
    cat >"forge-spirits-$component.service.d/30-github.conf" <<EOF
[Service]
Environment=FS_GITHUB_POLICY=$c/github.json
Environment=FS_GITHUB_STATE=$h/github-issuance
EOF
  done
fi
