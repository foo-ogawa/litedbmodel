#!/usr/bin/env bash
# The layered bench: the generated functions beside hand-written ones that do the same work, in five languages, with no
# database. Layer 1 replaces the leaves that run a statement with functions that answer from memory; layer 2 replaces the
# connection of the database driver. The operations with relations are of layer 2: their rows are made by the runtime. Times are of the clock; in Rust, of the CPU of the calling thread.
#
#   benchmark/layers/run.sh [runs] [--save|--check <file>]
#                                         # prints a table per layer; the runs show how far the numbers vary. The numbers
#                                         # are kept in a file, with measured.json beside it, or compared with those in one (report.mjs)
#
# Needs `npm run build` and the autoloader of php/ (`composer install`). BENCH_PYTHON names another python.
# @implements BENCH-2
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

# @implements BENCH-2
npx tsx benchmark/layers/emit-rows.ts > benchmark/layers/.rows.json
# The generated Go file, importing the leaves of the bench in place of the runtime's.
# @implements BENCH-2
mkdir -p go/lm_bench/layers/gen/leaf
sed '1d; s#^\t"\(.*\)/litedbmodel_runtime"$#\tlitedbmodel_runtime "\1/lm_bench/layers/replay"#' \
  go/lm_bench/layers/gen/flat/behaviors.go | gofmt > go/lm_bench/layers/gen/leaf/behaviors.go

# @implements BENCH-2
cells() {
  for db in '' mysql; do npx tsx --tsconfig benchmark/tsconfig.json --expose-gc --max-semi-space-size=1024 benchmark/layers/ts/main.ts $db; done
  (cd go && go run -tags bench_layers ./lm_bench/layers)
  (cd rust/orm_bench && cargo bench --quiet --features livedb --bench layer1 --bench layer2)
  (cd python && "${BENCH_PYTHON:-python3}" -m orm_bench_layers.main)
  (cd php && php orm_bench_layers/main.php 1 && php orm_bench_layers/main.php 2)
}
# @implements BENCH-2
runs="${1:-1}"
for _ in $(seq "$runs"); do cells; done | tee /dev/stderr | node benchmark/layers/report.mjs "${@:2}"
if [ "${2:-}" = --save ]; then node benchmark/measured.mjs "$(dirname "$3")/measured.json" "$runs"; fi
