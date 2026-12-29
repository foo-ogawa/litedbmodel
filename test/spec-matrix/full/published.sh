#!/usr/bin/env bash
# Writes test/spec-matrix/published/*.json: what the published version does. Run at the root, with the databases of the tests up.
#   bash test/spec-matrix/full/published.sh <folder of the unpacked package> <its version>
set -euo pipefail
[ -d "$1/src" ] || { echo "no src in $1"; exit 1; }
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
cp -r test vitest.config.ts tsconfig.json package.json "$work/"; cp -r "$1/src" "$work/src"; ln -s "$PWD/node_modules" "$work/node_modules"
(cd "$work" && PUBLISHED_VERSION=$2 node node_modules/.bin/vitest run --config test/spec-matrix/full/vitest.config.ts)
cp "$work"/test/spec-matrix/published/*.json test/spec-matrix/published/
