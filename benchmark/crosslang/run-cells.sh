#!/usr/bin/env bash
# ════════════════════════════════════════════════════════════════════════════
# Run the ORM-bench cells into results/ — the ONE reproducible command behind the report.
#
#   ./run-cells.sh <dialect> [reps] [warmup] [scale] [sets]
#
# `dialect` = sqlite | postgres | mysql. Each set runs every cell once, in a process of its own: `warmup` calls of an operation,
# then `reps` timed ones, on a fixture written anew; the next set starts from the next cell. `scale` (default 1) only names the output directory: it must
# match the fixture already emitted by `emit-setup.ts <scale>`, which this script does NOT re-emit (the
# fixture is shared by every cell, so re-emitting mid-run would measure two fixtures in one report).
#
# Every cell writes `cell,dialect,op,iter,us,rows` (`iter` counts on from set to set) to results/[scale-<scale>/]<lang>.<surface>.<dialect>.csv;
# `aggregate.mjs` renders them. A cell that cannot run on this dialect is a LOUD skip, never a silent one.
# ════════════════════════════════════════════════════════════════════════════
# @implements BENCH-1
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
DIALECT="${1:?usage: run-cells.sh <sqlite|postgres|mysql> [reps] [warmup] [scale] [sets]}"
REPS="${2:-100}"
WARMUP="${3:-30}"
SCALE="${4:-1}"
SETS="${5:-10}"

# @implements BENCH-1
OUT="$HERE/results"
[ "$SCALE" != "1" ] && OUT="$OUT/scale-$SCALE"
mkdir -p "$OUT"

# ── arm64 TOOLCHAIN, PINNED AND GUARDED. On an Apple-Silicon host the default PATH can point at an x86
# Homebrew (/usr/local) — so `node`, `go`, `php`, `cargo` resolve to x86_64 binaries that run under
# Rosetta, while python (a universal binary) runs arm64. That mixes architectures AND measures emulation,
# not the machine. Every number this harness prints must be arm64-native, so the toolchain is resolved to
# arm64 here and a mismatch is a HARD failure, never a silent Rosetta run. On an arm64 linux host (the
# Docker Sandboxes VM) every tool is already native arm64.
#
# Override any entry with BENCH_NODE / BENCH_GO / BENCH_PHP / BENCH_PYTHON; otherwise: node from the
# newest arm64 nvm install, go/php from /opt/homebrew (arm64 Homebrew) when present, python3 from PATH.
# Rust builds with --target set to the arm64 triple of this OS.
# @implements BENCH-1
case "$(uname -s)" in
  Darwin) RUST_TARGET="aarch64-apple-darwin" ;;
  Linux) RUST_TARGET="aarch64-unknown-linux-gnu" ;;
  *) echo "✗ unsupported OS '$(uname -s)' — no arm64 rust target for it."; exit 1 ;;
esac
# @implements BENCH-1
pick_arm64_node() {
  [ -n "${BENCH_NODE:-}" ] && { echo "$BENCH_NODE"; return; }
  local n
  for n in $(ls -1d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -rV); do
    [ -x "$n" ] && file "$n" | grep -q arm64 && { echo "$n"; return; }
  done
}
# @implements BENCH-1
BENCH_NODE="$(pick_arm64_node)"
[ -n "$BENCH_NODE" ] && export PATH="$(dirname "$BENCH_NODE"):$PATH"
[ -d /opt/homebrew/bin ] && export PATH="/opt/homebrew/bin:$PATH"
NODE="${BENCH_NODE:-node}"; GO="${BENCH_GO:-go}"; PHP="${BENCH_PHP:-php}"; PY="${BENCH_PYTHON:-python3}"

# node/go/php resolve to THIN arm64 binaries, which run arm64 whatever the parent shell is. python3 here
# is a UNIVERSAL binary, and macOS does not propagate an `arch -arm64` preference to a grandchild — so a
# python spawned two shells deep from this x86 login shell runs x86. Launch it as a DIRECT child of
# `arch -arm64` (that IS honoured), but only when the plain invocation is not already arm64.
# @implements BENCH-1
PY_LAUNCH="$PY"
if [ "$($PY -c 'import platform;print(platform.machine())' 2>/dev/null)" != "arm64" ] \
   && [ "$(arch -arm64 $PY -c 'import platform;print(platform.machine())' 2>/dev/null)" = "arm64" ]; then
  PY_LAUNCH="arch -arm64 $PY"
fi

# @implements BENCH-1
guard_arch() { # name actual  → fail unless arm64
  case "$2" in
    arm64|aarch64) : ;;
    *) echo "✗ $1 is '$2', not arm64 — refusing to publish Rosetta/x86 numbers on an arm64 host."; echo "  Fix the arm64 toolchain (see the block in run-cells.sh) or set BENCH_$1."; exit 1 ;;
  esac
}
# @implements BENCH-1
guard_arch NODE "$("$NODE" -p process.arch 2>/dev/null)"
guard_arch GO   "$("$GO" env GOARCH 2>/dev/null)"
guard_arch PHP  "$("$PHP" -r 'echo php_uname("m");' 2>/dev/null)"
guard_arch PYTHON "$($PY_LAUNCH -c 'import platform;print(platform.machine())' 2>/dev/null)"

# The guards above prove the INTERPRETERS are arm64. They say nothing about the NATIVE MODULES those
# interpreters load, and `node_modules` carries per-platform ones: `npm ci` run from an x86 shell installs
# `@esbuild/darwin-x64` and builds better-sqlite3 for x64, and the arm64 node this script correctly pinned
# then cannot load either. That combination fails LATE and in a voice that sounds like a bench problem —
# "op-SQL derivation failed on <dialect> — the SDK cells cannot bind the captured statements", with
# esbuild's own "installed for another platform" three frames down — and it took all three dialects with
# it, zero cells run (#252). The arch of a tree is not visible in `process.arch`, so it is asked the only
# way that cannot be wrong: LOAD the module, with the node that will do the loading.
#
# Not `check-installed-deps.mjs` (#245), which answers a different question — tree ↔ lockfile — and whose
# UNEXPECTED half would refuse a tree these cells run perfectly well on. `require()` alone is not enough
# either: better-sqlite3 resolves its binding lazily, inside `new Database()`.
# @implements BENCH-1
guard_node_module() { # label  probe  fix
  if ! (cd "$ROOT" && "$NODE" -e "$2") >/dev/null 2>&1; then
    echo "✗ $1 cannot be loaded by $NODE (process.arch = $("$NODE" -p process.arch))."
    (cd "$ROOT" && "$NODE" -e "$2") 2>&1 | grep -v '^\s*$' | head -4 | sed 's/^/    /'
    echo "  $3"
    exit 1
  fi
}
# @implements BENCH-1
guard_node_module esbuild "require('esbuild').transformSync('1')" \
  "Reinstall with THIS node: rm -rf node_modules && npm ci (from a shell where \`node -p process.arch\` is arm64)."
if [ "$DIALECT" = sqlite ]; then
  guard_node_module better-sqlite3 "new (require('better-sqlite3'))(':memory:').close()" \
    "Rebuild it for THIS node: npm rebuild better-sqlite3 (or rm -rf node_modules && npm ci from an arm64 shell)."
fi
echo "arch: node/go/php/python all arm64; rust → $RUST_TARGET; node_modules loadable by $("$NODE" -p process.arch) node"

# ── EXCLUSIVE. One run of this harness at a time, machine-wide — not per dialect. Two reasons, and both
# produce numbers that look plausible and are wrong:
#   1. every cell DROP/CREATEs the same `benchmark_*` tables, so a second run pulls the fixture out from
#      under the first (`Table 'benchmark_tenant_users' doesn't exist` mid-seed is what that looks like);
#   2. even on separate servers, two runs contend for the CPU they are measuring.
# `mkdir` is the atomic test-and-set. A stale directory from a killed run is reclaimed by checking the pid.
# @implements BENCH-1
LOCK="${TMPDIR:-/tmp}/litedbmodel-crosslang-bench.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  owner="$(cat "$LOCK/pid" 2>/dev/null || echo '?')"
  if [ "$owner" != '?' ] && kill -0 "$owner" 2>/dev/null; then
    echo "✗ another crosslang bench run is live (pid $owner). Concurrent runs corrupt each other's fixture"
    echo "  AND skew each other's timings — refusing to produce numbers. Wait for it, or kill it."
    exit 1
  fi
  echo "  (reclaiming a stale lock from pid $owner)" >&2
  rm -rf "$LOCK" && mkdir "$LOCK" || { echo "✗ cannot take $LOCK"; exit 1; }
fi
echo $$ > "$LOCK/pid"
trap 'rm -rf "$LOCK"' EXIT INT TERM

# Complete the artifact for this dialect, so every cell runs the SAME work rather than its own idea of it
# (#172). Two steps, in this order, and both before the fixture check so the check sees the merged file:
#
#   1. CAPTURE the per-op SQL from the GENERATED module at the runtime seam. It has to be a capture and
#      not a copy — PostgreSQL's relation predicates carry a cast token the runtime resolves from the key
#      param's element type, so the final text is only knowable by running it.
#   2. DERIVE what the statements imply but do not say: the MySQL RETURNING recovery (which the runtime
#      issues BELOW the seam, so it cannot be captured) and each batch write's own column order. Both
#      come from the library's own code, never from a cell's guess.
# @implements BENCH-1
(cd "$ROOT/go" && "$GO" run -tags "bench_$DIALECT" ./lm_bench/lm_orm_native/ sql >/dev/null) || {
  echo "✗ op-SQL capture failed on $DIALECT — the SDK cells have no statements to run"; exit 1
}
npx tsx "$HERE/derive-ops.ts" "$DIALECT" || {
  echo "✗ op-SQL derivation failed on $DIALECT — the SDK cells cannot bind the captured statements"; exit 1
}

# The fixture must already be the one this run claims to measure.
# @implements BENCH-1
node -e "
  let d;
  try { d = require('$HERE/.setup/$DIALECT.json'); }
  catch { console.error('✗ no fixture — run: npx tsx benchmark/crosslang/emit-setup.ts $SCALE'); process.exit(1); }
  if (String(d.scale) !== '$SCALE') {
    console.error(\`✗ .setup/$DIALECT.json is scale \${d.scale}, not $SCALE — run: npx tsx benchmark/crosslang/emit-setup.ts $SCALE\`);
    process.exit(1);
  }
  console.error(\`fixture: scale \${d.scale}, \${Object.values(d.counts).reduce((a,b)=>a+b,0)} rows\`);
" || exit 1

# ── VERIFY: every cell issues the SAME work, checked BEFORE anything is timed. ───────────────────────
# Each cell's proof pass prints one `proof,<surface>,<dialect>,<op>,<statements>,<rows>,<result>` line per op
# (`<result>`: the digest of what a read returned, or of what a write left: go/lm_bench/setup/digest.go) — the
# ONE machine-readable format all ten share. This collects them and fails the run if any (op) is not
# single-valued across the cells.
#
# It is a phase of its own, ahead of the measurement, because the point is to refuse to PRODUCE numbers
# that are not comparable rather than to publish them and note a disagreement underneath. `aggregate.mjs`
# already compares rows/op after the fact, and #172 is the case that slipped through it: two cells issuing
# different SQL for `compositeRelations` moved the same 11,100 rows by coincidence. Statements are checked
# here as well as rows, and the run stops on the spot.
# @implements BENCH-1
PROOF="$(mktemp)"
trap 'rm -rf "$LOCK"; rm -f "$PROOF"' EXIT INT TERM
verify_fail=0
# @implements BENCH-1
prove() { # <name> <working-dir> <command…>
  local name="$1" dir="$2"; shift 2
  local out
  if ! out="$( (cd "$dir" && "$@") 2>&1 )"; then
    echo "   ✗ $name did not complete its proof pass on $DIALECT"
    echo "$out" | tail -20
    verify_fail=$((verify_fail + 1))
    return
  fi
  local n
  n="$(printf '%s\n' "$out" | grep -c '^proof,' || true)"
  if [ "$n" -eq 0 ]; then
    echo "   ✗ $name printed no proof lines — it cannot be checked against the other cells"
    verify_fail=$((verify_fail + 1))
    return
  fi
  printf '%s\n' "$out" | grep '^proof,' | sed "s|^|$name,|" >> "$PROOF"
  echo "   ✓ $name ($n ops)"
}

# @implements BENCH-1
echo "── verify: every cell issues the same statements and moves the same rows ($DIALECT)"
npx tsc -p "$HERE/ts-cell/tsconfig.json" || exit 1
TS_MAIN="$ROOT/benchmark/crosslang-build/ts-cell/main.js"
prove typescript.native "$ROOT" "$NODE" "$TS_MAIN" safety codegen "$DIALECT"
prove typescript.runtime "$ROOT" "$NODE" "$TS_MAIN" safety runtime "$DIALECT"
prove typescript.sdk "$ROOT" "$NODE" "$TS_MAIN" safety sdk "$DIALECT"
prove typescript.sdk-number "$ROOT" "$NODE" "$TS_MAIN" safety sdk-number "$DIALECT"
prove go.native "$ROOT/go" "$GO" run -tags "bench_$DIALECT" ./lm_bench/lm_orm_native/
prove go.sdk    "$ROOT/go" "$GO" run ./lm_bench/lm_orm/ "$DIALECT"
RUST_FEATURES=""
[ "$DIALECT" = "sqlite" ] || RUST_FEATURES="--features livedb,target_$DIALECT"
prove rust.native "$ROOT/rust" cargo run --quiet --release --target "$RUST_TARGET" --manifest-path orm_bench/Cargo.toml $RUST_FEATURES -- safety
RUST_SDK_FEATURES=""
[ "$DIALECT" = "sqlite" ] || RUST_SDK_FEATURES="--features livedb"
prove rust.sdk "$ROOT/rust" cargo run --quiet --release --target "$RUST_TARGET" --manifest-path orm_bench_sdk/Cargo.toml $RUST_SDK_FEATURES -- safety "$DIALECT"
prove python.native "$ROOT/python" $PY_LAUNCH -m orm_bench.main safety "$DIALECT"
prove python.sdk    "$ROOT/python" $PY_LAUNCH -m orm_bench_sdk.main safety "$DIALECT"
prove php.native "$ROOT/php" "$PHP" orm_bench/main.php safety "$DIALECT"
prove php.sdk    "$ROOT/php" "$PHP" orm_bench_sdk/main.php safety "$DIALECT"

# @implements BENCH-1
[ "$verify_fail" -gt 0 ] && { echo "✗ $verify_fail cell(s) could not be verified on $DIALECT — refusing to measure."; exit 1; }
node -e '
  const fs = require("fs");
  // cell,surface,dialect,op,statements,rows — one line per op per cell, from each cell own proof pass.
  const rows = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").map((l) => l.split(","));
  import(process.argv[2]).then(({ ORM_OP_IDS }) => {
  const by = new Map();
  const byCell = new Map();
  for (const line of rows) {
    // `<cell>,proof,<surface>,<dialect>,<op>,<statements>,<rows>,<result>` — the cell name is prefixed by `prove`.
    const [cell, , surface, dialect, op, stmts, rowCount, result] = line;
    if (!["native", "sdk", "sdk-number", "runtime"].includes(surface)) continue;
    const key = `${dialect}|${op}`;
    if (!by.has(key)) by.set(key, new Map());
    const seen = by.get(key);
    const value = `${stmts} statements / ${rowCount} rows${result ? ` / result ${result}` : ""}`;
    if (!seen.has(value)) seen.set(value, []);
    seen.get(value).push(cell);
    if (!byCell.has(cell)) byCell.set(cell, new Set());
    byCell.get(cell).add(op);
  }
  // COVERAGE, checked FIRST: single-valued only means "nobody disagreed", and an op a cell never reported
  // has nobody to disagree with. Two cells reporting disjoint halves compared nothing and still printed a
  // count that reads like a full matrix (#243). So each cells op set must BE the contract axis.
  const short = [...byCell]
    .map(([cell, ops]) => [cell, ORM_OP_IDS.filter((op) => !ops.has(op)), [...ops].filter((op) => !ORM_OP_IDS.includes(op))])
    .filter(([, missing, extra]) => missing.length > 0 || extra.length > 0);
  if (short.length > 0) {
    console.error(`\n✗ cell(s) did not report all ${ORM_OP_IDS.length} ops of contract.ts — the rest is compared against nothing, so nothing is measured:\n`);
    for (const [cell, missing, extra] of short) {
      if (missing.length) console.error(`  ${cell}  missing ${missing.length}/${ORM_OP_IDS.length}: ${missing.join(", ")}`);
      if (extra.length) console.error(`  ${cell}  not in contract.ts: ${extra.join(", ")}`);
    }
    console.error("\nORM_OP_IDS (contract.ts) is the op axis every cell runs — a cell that reports a subset is");
    console.error("not the comparison this harness claims to make.");
    process.exit(1);
  }
  const bad = [...by].filter(([, seen]) => seen.size > 1);
  if (bad.length === 0) {
    console.log(`   ✓ ${byCell.size} cell(s) × all ${ORM_OP_IDS.length} contract op(s): every cell issues the same statements, moves the same rows, and returns or leaves the same values.`);
    process.exit(0);
  }
  console.error("\n✗ cells disagree on the work an op does — they are not comparable, so nothing is measured:\n");
  for (const [key, seen] of bad) {
    console.error(`  ${key.replace("|", "  ")}`);
    for (const [value, list] of seen) console.error(`      ${value}  ←  ${list.join(", ")}`);
  }
  console.error("\nEvery statement, value and RETURNING recovery comes from .setup/<dialect>.json. A cell that");
  console.error("disagrees is reading something else, or binding it differently.");
  process.exit(1);
  }).catch((e) => { console.error(`✗ cannot read the op axis from contract.ts: ${e.message}`); process.exit(1); });
' "$PROOF" "$ROOT/benchmark/crosslang-build/contract.js" || exit 1
# How many statements an operation sends: every cell sends as many.
{ echo op,statements; awk -F, '!seen[$5]++ { print $5 "," $6 }' "$PROOF"; } > "$OUT/statements.$DIALECT.csv"
echo

# @implements BENCH-1
fail=0
# run <set> <lang>.<surface> <working-dir> <command…> — keeps only the CSV body, and reports a dead cell loudly.
# @implements BENCH-1
run() {
  local set="$1" name="$2" dir="$3"; shift 3
  local csv="$OUT/${name}.${DIALECT}.csv" part
  [ "$set" -gt 0 ] && [ ! -f "$csv" ] && return # it failed before
  echo "── $name ($DIALECT, set $((set + 1))/$SETS, reps=$REPS warmup=$WARMUP scale=$SCALE)"
  part="$(mktemp)"
  if (cd "$dir" && "$@") | grep -E '^(cell,|(native|sdk|sdk-number|runtime),)' > "$part"; then
    if [ "$set" -eq 0 ]; then cat "$part" > "$csv"; else awk -F, -v OFS=, -v from=$((set * REPS)) 'NR > 1 { $4 += from; print }' "$part" >> "$csv"; fi
    echo "   → $csv ($(($(wc -l < "$csv") - 1)) samples)"
  else
    echo "   ✗ FAILED — $name did not run on $DIALECT; no numbers for it in the report"
    rm -f "$csv"
    fail=$((fail + 1))
  fi
  rm -f "$part"
}

# TypeScript has four modes (codegen is labelled `native`, the twin of the other languages' native cells). In Go the dialect
# is a BUILD tag on the native cell (the generated module is baked per dialect); in Rust it is a cargo FEATURE on the native
# cell, and an argument on the SDK cell (both settled above).
# @implements BENCH-1
cell() {
  local set="$1"
  case "$2" in
    0) run "$set" typescript.native "$ROOT" "$NODE" "$TS_MAIN" codegen "$DIALECT" "$REPS" "$WARMUP" ;;
    1) run "$set" typescript.runtime "$ROOT" "$NODE" "$TS_MAIN" runtime "$DIALECT" "$REPS" "$WARMUP" ;;
    2) run "$set" typescript.sdk "$ROOT" "$NODE" "$TS_MAIN" sdk "$DIALECT" "$REPS" "$WARMUP" ;;
    3) run "$set" go.native "$ROOT/go" "$GO" run -tags "bench_$DIALECT" ./lm_bench/lm_orm_native/ bench "$REPS" "$WARMUP" ;;
    4) run "$set" go.sdk "$ROOT/go" "$GO" run ./lm_bench/lm_orm/ "$DIALECT" bench "$REPS" "$WARMUP" ;;
    5) run "$set" rust.native "$ROOT/rust" cargo run --quiet --release --target "$RUST_TARGET" --manifest-path orm_bench/Cargo.toml $RUST_FEATURES -- "$REPS" "$WARMUP" ;;
    6) run "$set" rust.sdk "$ROOT/rust" cargo run --quiet --release --target "$RUST_TARGET" --manifest-path orm_bench_sdk/Cargo.toml $RUST_SDK_FEATURES -- "$DIALECT" "$REPS" "$WARMUP" ;;
    7) run "$set" python.native "$ROOT/python" $PY_LAUNCH -m orm_bench.main "$DIALECT" "$REPS" "$WARMUP" ;;
    8) run "$set" python.sdk "$ROOT/python" $PY_LAUNCH -m orm_bench_sdk.main "$DIALECT" "$REPS" "$WARMUP" ;;
    9) run "$set" php.native "$ROOT/php" "$PHP" orm_bench/main.php "$DIALECT" "$REPS" "$WARMUP" ;;
    10) run "$set" php.sdk "$ROOT/php" "$PHP" orm_bench_sdk/main.php "$DIALECT" "$REPS" "$WARMUP" ;;
    11) run "$set" typescript.sdk-number "$ROOT" "$NODE" "$TS_MAIN" sdk-number "$DIALECT" "$REPS" "$WARMUP" ;;
  esac
}
# @implements BENCH-1
for ((set = 0; set < SETS; set++)); do
  for ((k = 0; k < 12; k++)); do cell "$set" $(((set + k) % 12)); done
done

# @implements BENCH-1
echo
if [ "$fail" -gt 0 ]; then
  echo "✗ $fail cell(s) failed on $DIALECT — the report will show them as SKIP."
  exit 1
fi
echo "✓ every cell ran on $DIALECT → $OUT"
"$NODE" "$ROOT/benchmark/measured.mjs" "$OUT/measured.json" "$SETS"
