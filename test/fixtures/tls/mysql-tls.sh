#!/usr/bin/env bash
# @verifies CONF-2
# A MySQL server with the test certificates and these accounts (password testpass). Runs in the mysql image,
# as its own user.
#   tlsuser   TLS required
#   certuser  TLS and a client certificate signed by ca.pem required
#   pkuser    TLS not required; may FLUSH PRIVILEGES, which drops the server's password cache, so the next
#             connection exchanges the password again
#   mysql-tls.sh <certs dir> <port>
set -euo pipefail

certs="$1"
port="$2"
dir="$(mktemp -d)"

cat > "$dir/init.sql" <<'SQL'
CREATE DATABASE testdb;
CREATE USER tlsuser@'%' IDENTIFIED WITH caching_sha2_password BY 'testpass' REQUIRE SSL;
CREATE USER certuser@'%' IDENTIFIED WITH caching_sha2_password BY 'testpass' REQUIRE X509;
CREATE USER pkuser@'%' IDENTIFIED WITH caching_sha2_password BY 'testpass';
GRANT ALL ON testdb.* TO tlsuser@'%', certuser@'%', pkuser@'%';
GRANT RELOAD ON *.* TO pkuser@'%';
SQL

mysqld --no-defaults --initialize-insecure --datadir="$dir/data" >/dev/null 2>&1
exec mysqld --no-defaults --datadir="$dir/data" --port="$port" --bind-address='*' \
  --socket="$dir/mysql.sock" --pid-file="$dir/mysqld.pid" --mysqlx=OFF --skip-log-bin \
  --ssl-ca="$certs/ca.pem" --ssl-cert="$certs/server.pem" --ssl-key="$certs/server.key" \
  --caching-sha2-password-public-key-path="$certs/server-public.pem" \
  --caching-sha2-password-private-key-path="$certs/server-private.pem" \
  --init-file="$dir/init.sql"
