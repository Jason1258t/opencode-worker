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
