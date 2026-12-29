#!/usr/bin/env bash
# Writes dist/spec-matrix: a copy of the trees of Go, Python, PHP and Rust with the methods of declarations.ts in the place of
# those of conformance/. Run at the root before a release, with the databases of the tests up. Then, in dist/spec-matrix, a language is run with
#   tsx conformance/livedb-run.ts --leg <go|python|php|rust>
set -euo pipefail
out=dist/spec-matrix
rm -rf "$out"; mkdir -p "$out/rust"
cp -r conformance go python php "$out/"
for f in rust/*; do [ "$f" = rust/target ] || cp -r "$f" "$out/rust/"; done
# The tests beside the modules of conformance/ are of its methods
find "$out/go/conformance/gen" -name "*_test.go" -delete
cp package.json "$out/"; ln -s ../../node_modules "$out/node_modules"
SPEC_MATRIX_LANGUAGES=$out node node_modules/.bin/vitest run --config test/spec-matrix/full/vitest.config.ts
