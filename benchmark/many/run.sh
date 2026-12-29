#!/usr/bin/env bash
# Reads of many rows, 1,000 to 100,000 of them, in five languages: the generated code beside hand-written functions, and in
# TypeScript DBModel. The published bench reads 100 rows and the relations of 50 to 150; this shows what a row more costs.
#
#   benchmark/many/run.sh check                      # do all sides give the same rows
#   benchmark/many/run.sh time [sets] [rows,...]     # the time and the memory of a call, a process for each side: default 5 and
#                                                    # 1000,10000,100000
#   benchmark/many/run.sh peak [rows,...]            # the most memory of a process that reads 20 times
#
# The lines go to benchmark-build/<mode>.csv: <language>,<side>,<op>,<rows>,<set>,<us>,<bytes>,<allocations>,<collections>
# with the database before them. Go and Rust read PostgreSQL alone.
#
# Needs `npm run build` `(cd benchmark && npm ci)`, the autoloader of php/, Go, Rust and the two databases (TEST_* variables).
# BENCH_PYTHON names another python. BUILT=1 runs what the last run built.
# @implements BENCH-1
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
MODE="${1:?usage: run.sh check | time [sets] [rows,...] | peak [rows,...]}"
OUT=benchmark-build
PYTHON="${BENCH_PYTHON:-python3}"

# @implements BENCH-1
if [ -z "${BUILT:-}" ]; then
  npx tsx --tsconfig benchmark/tsconfig.json benchmark/many/gen.ts
  npx tsc -p benchmark/many/tsconfig.json
  echo '{ "type": "module" }' > "$OUT/package.json"
  (cd go && go build -tags bench_many -o "../$OUT/go-many" ./lm_bench/many)
  (cd rust/orm_bench && cargo bench --quiet --no-run --features many --bench many)
fi
for dialect in postgres mysql; do npx tsx --tsconfig benchmark/tsconfig.json benchmark/many/setup.ts "$dialect"; done

# cell <language> <arguments of the cell...>
# @implements BENCH-1
cell() {
  local language=$1 mode=$2 dialect=$3
  shift
  case $language in
    typescript) node --expose-gc "$OUT/many/many.js" "$@" ;;
    python) (cd python && "$PYTHON" -m orm_bench_many.main "$@") ;;
    php) (cd php && php orm_bench_many/main.php "$@") ;;
    go) [ "$dialect" = mysql ] || "$OUT/go-many" "$mode" "${@:3}" ;;
    rust) [ "$dialect" = mysql ] || (cd rust/orm_bench && cargo bench --quiet --features many --bench many -- "$mode" "${@:3}") ;;
  esac
}
# @implements BENCH-1
LANGUAGES=(typescript python php go rust)

if [ "$MODE" = check ]; then
  for dialect in postgres mysql; do for language in "${LANGUAGES[@]}"; do cell "$language" check "$dialect" 10000 | sed "s/^/$language: /"; done; done
  exit
fi

# @implements BENCH-1
FILE="$OUT/$MODE.csv"
: > "$FILE"
if [ "$MODE" = time ]; then SETS="${2:-5}" ROWS="${3:-1000,10000,100000}"; else SETS=1 ROWS="${2:-1000,10000,100000}"; fi
for set in $(seq 0 $((SETS - 1))); do
  for rows in ${ROWS//,/ }; do
    reps=$((rows >= 100000 ? 5 : rows >= 10000 ? 20 : 50))
    for dialect in postgres mysql; do for op in narrow wide; do for language in "${LANGUAGES[@]}"; do
      sides=(hand generated)
      [ "$language" != typescript ] || sides+=(dbmodel)
      # Each set starts from another side.
      for k in "${!sides[@]}"; do
        side="${sides[(k + set) % ${#sides[@]}]}"
        if [ "$MODE" = time ]; then more=("$set" "$reps"); else more=(); fi
        cell "$language" "$MODE" "$dialect" "$side" "$op" "$rows" "${more[@]}" | sed "s/^/$dialect,/" | tee -a "$FILE"
      done
    done; done; done
  done
done
