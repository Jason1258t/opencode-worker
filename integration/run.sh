#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
profile=$(mktemp -d /tmp/forge.XXXXXXXX)
trap 'rm -rf "$profile"' EXIT
(cd ../frontend && npm run build)
(cd ../worker && go build -o "$profile/forge" ./cmd/forge-spirits)
go build -o "$profile/stand" .
(
  cd "$profile"
  mkdir data project
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=local-test -keyout ca.key -out ca.pem
  for role in server worker; do
    openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$role" -keyout "$role.key" -out "$role.csr"
    echo "extendedKeyUsage=serverAuth" >ext
    if [ "$role" = server ]; then
      echo 'subjectAltName=IP:127.0.0.1' >>ext
    else
      echo 'extendedKeyUsage=clientAuth' >ext
    fi
    openssl x509 -req -days 1 -in "$role.csr" -CA ca.pem -CAkey ca.key -CAcreateserial -extfile ext -out "$role.pem"
  done
) > "$profile/pki.log" 2>&1 || { cat "$profile/pki.log"; exit 1; }
"$profile/stand" "$profile"
