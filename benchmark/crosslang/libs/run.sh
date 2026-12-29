#!/usr/bin/env bash
# litedbmodel beside other libraries, in TypeScript: the operations of contract.ts, on the fixture of the other cells.
#
#   benchmark/crosslang/libs/run.sh <postgres|mysql|sqlite> [sets]    # the time of each call against the database
#   benchmark/crosslang/libs/run.sh memory [sets]                     # `pg` answers from memory: the time in the library alone
#   benchmark/crosslang/libs/run.sh check <postgres|mysql|sqlite>     # do all give and write the same, in how many statements
#   benchmark/crosslang/libs/run.sh texts <postgres|mysql|sqlite>     # how many texts the statements of a read have, and which stay prepared
#   benchmark/crosslang/libs/run.sh returns <postgres|mysql|sqlite>   # what each gives its caller: classes, types, relations
#
# A set is a process of its own and starts from the next library. The lines go to results/libs.<name>.csv, each set as it ends;
# report.ts makes the tables. SERIES, OPS, REPS (100) and WARMUP (3000,300: calls of one row, and of many) narrow or shorten a run.
# BUILT=1 runs what the last run built; CAPTURED=1 builds with the fixture in .setup/ as it is. PUBLISHED_ROOT: a directory with another version's dist/ and benchmark/crosslang-build/, which is a series of its own.
#
# Needs `npm ci && npm run build` `(cd benchmark && npm ci && npm run prisma:generate)`, Go and the three databases.
# @implements BENCH-3
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
OUT=benchmark/crosslang-build
MODE="${1:?usage: run.sh <postgres|mysql|sqlite|memory> [sets] | check|texts|returns <postgres|mysql|sqlite>}"

# @implements BENCH-3
if [ -z "${BUILT:-}" ]; then
  [ -n "${CAPTURED:-}" ] || npx tsx benchmark/crosslang/emit-setup.ts 1
  # The statements the hand-written functions run are those of the generated code (run-cells.sh).
  for dialect in postgres mysql sqlite; do
    [ -n "${CAPTURED:-}" ] || (cd go && go run -tags "bench_$dialect" ./lm_bench/lm_orm_native/ sql > /dev/null)
    npx tsx benchmark/crosslang/derive-ops.ts "$dialect"
  done
  npx tsc -p benchmark/crosslang/ts-cell/tsconfig.json
  npx tsc -p benchmark/crosslang/libs/tsconfig.json
  # The generated code takes the place of the methods for the whole process, so each way of running them has a copy.
  for copy in generated runtime; do
    mkdir -p "$OUT/copies/$copy/benchmark/crosslang-build"
    cp -R dist package.json "$OUT/copies/$copy/"
    # It sets how `pg` reads an integer, for all who load the same one.
    mkdir -p "$OUT/copies/$copy/node_modules"
    cp -RL node_modules/{pg,pg-*,pgpass,postgres-*,split2,xtend} "$OUT/copies/$copy/node_modules/"
    cp -R "$OUT"/*.js "$OUT/ts-cell" "$OUT/copies/$copy/benchmark/crosslang-build/"
  done
fi
# @implements BENCH-3
export GENERATED_ROOT="$PWD/$OUT/copies/generated" RUNTIME_ROOT="$PWD/$OUT/copies/runtime" TZ=UTC

# @implements BENCH-3
if [ "$MODE" = check ] || [ "$MODE" = texts ] || [ "$MODE" = returns ]; then exec node "$OUT/libs/main.js" "$MODE" "${2:?a dialect}"; fi
# @implements BENCH-3
FILE="benchmark/crosslang/results/libs.$MODE.csv"
: > "$FILE"
for set in $(seq 0 $((${2:-10} - 1))); do
  echo "set,$set" >> "$FILE"
  if [ "$MODE" = memory ]; then node "$OUT/libs/main.js" memory >> "$FILE"; else node "$OUT/libs/main.js" bench "$MODE" "$set" >> "$FILE"; fi
done
node benchmark/measured.mjs benchmark/crosslang/results/measured.json "${2:-10}"
npx tsx benchmark/crosslang/libs/report.ts "$FILE"
