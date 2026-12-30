#!/usr/bin/env bash
# @verifies CONF-5
# A PostgreSQL server that accepts TCP connections over TLS only. Runs in the postgres image, as its own user.
#   postgres-tls.sh <certs dir> <port>
set -euo pipefail

certs="$1"
port="$2"
data="$(mktemp -d)/data"

initdb -D "$data" -U testuser --pwfile=<(echo testpass) --auth=scram-sha-256 >/dev/null
cp "$certs/server.pem" "$certs/server.key" "$certs/ca.pem" "$data/"
chmod 600 "$data/server.key"
printf '%s\n' 'hostssl all all 0.0.0.0/0 scram-sha-256' 'hostssl all all ::/0 scram-sha-256' > "$data/pg_hba.conf"

exec postgres -D "$data" -p "$port" -h '*' -k '' \
  -c ssl=on -c ssl_cert_file=server.pem -c ssl_key_file=server.key -c ssl_ca_file=ca.pem
