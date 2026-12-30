#!/usr/bin/env bash
# @verifies CONF-2, CONF-5
# Throwaway TLS material for the TLS connection tests, made at test time and never committed.
#   bash test/fixtures/tls/gen-certs.sh [dir]     # dir: /tmp/litedbmodel-tls by default
# ca.pem            the CA that signs the server's certificate (names: localhost, 127.0.0.1) and the client's
# other-ca.pem      a CA that signs nothing here
# rogue.pem         a self-signed server certificate (names: localhost, 127.0.0.1) of a server that is not ours
# server-public.pem the server's RSA public key for MySQL password exchange without TLS
# other-public.pem  a public key the server does not hold
# The key files are world-readable: the DB containers run as their own users.
set -euo pipefail

dir="${1:-/tmp/litedbmodel-tls}"
mkdir -p "$dir"
cd "$dir"

ca() {
  openssl req -x509 -newkey rsa:2048 -nodes -days 7 -subj "/CN=litedbmodel test $1" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -keyout "$1.key" -out "$1.pem" 2>/dev/null
}

signed() { # name common-name extensions
  openssl req -newkey rsa:2048 -nodes -subj "/CN=$2" -keyout "$1.key" -out "$1.csr" 2>/dev/null
  printf '%s\n' "$3" > "$1.ext"
  openssl x509 -req -in "$1.csr" -CA ca.pem -CAkey ca.key -CAcreateserial -days 7 -extfile "$1.ext" -out "$1.pem" 2>/dev/null
}

ca ca
ca other-ca
signed server localhost $'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth'
signed client testclient 'extendedKeyUsage=clientAuth'
openssl req -x509 -newkey rsa:2048 -nodes -days 7 -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
  -keyout rogue.key -out rogue.pem 2>/dev/null
for name in server other; do
  openssl genrsa -out "$name-private.pem" 2048 2>/dev/null
  openssl rsa -in "$name-private.pem" -pubout -out "$name-public.pem" 2>/dev/null
done
chmod 644 ./*.pem ./*.key
