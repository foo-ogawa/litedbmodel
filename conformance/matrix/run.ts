/**
 * 表の実行: 生成 → 表（server の 2 つの DB）を作る → 5 言語の実行役 → 照らして、6 項目の表を作る。
 *
 *   npx tsx conformance/matrix/run.ts                       全部
 *   npx tsx conformance/matrix/run.ts --require-complete    表に未実施の欄があっても失敗にする
 *
 * `livedb-run.ts` が最後に呼ぶ。5 言語の道具が 1 台にそろっている事が前提（CI の `conformance-livedb`）。
 * 出力（生成コード・各言語の結果・`table.md`）は `conformance/.generated-livedb/matrix`。
 */
import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const OUT = join(ROOT, 'conformance', '.generated-livedb', 'matrix');
const EXEC = join(HERE, 'exec');

/** `src/` は CommonJS のパッケージの下にあるので、ESM だけの behavior-contracts を読めるように束ねる。 */
function bundle(entry: string, outfile: string): void {
  buildSync({
    entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'error', tsconfig: join(ROOT, 'conformance', 'tsconfig.json'),
    alias: { 'litedbmodel/scp': join(ROOT, 'src', 'scp', 'index.ts') },
    external: ['better-sqlite3', 'pg', 'mysql2', 'mysql2/promise', 'behavior-contracts', 'typescript', 'libpg-query'],
    banner: { js: "import { createRequire as _createRequire } from 'node:module'; const require = _createRequire(import.meta.url);" },
  });
}

/** 1 つの命令を流す。`into` があれば、標準出力をそのファイルに書く。 */
function run(what: string, command: string, args: readonly string[], options: { cwd?: string; into?: string; env?: Record<string, string> } = {}): boolean {
  const started = Date.now();
  const file = options.into === undefined ? undefined : openSync(options.into, 'w');
  const p = spawnSync(command, args, { cwd: options.cwd ?? ROOT, env: { ...process.env, ...options.env }, stdio: ['ignore', file ?? 'inherit', 'inherit'] });
  if (file !== undefined) closeSync(file);
  const ok = p.error === undefined && p.status === 0;
  console.log(`  [${ok ? 'OK  ' : 'FAIL'}] ${what}（${((Date.now() - started) / 1000).toFixed(1)} 秒）${p.error === undefined ? '' : ` ${p.error.message}`}`);
  return ok;
}

export function runMatrix(livedb: readonly string[] = []): boolean {
  mkdirSync(OUT, { recursive: true });
  const tools = join(ROOT, 'conformance', '.generated-livedb');
  bundle(join(HERE, 'build.ts'), join(tools, 'matrix-build.mjs'));
  bundle(join(HERE, 'report.ts'), join(tools, 'matrix-report.mjs'));
  bundle(join(EXEC, 'run.ts'), join(tools, 'matrix-run.mjs'));
  if (!run('生成', 'node', [join(tools, 'matrix-build.mjs'), OUT])) return false;
  for (const d of ['sqlite', 'postgres', 'mysql']) bundle(join(OUT, 'ts', `${d}.ts`), join(OUT, 'ts', `${d}.mjs`));

  const ts = [join(tools, 'matrix-run.mjs'), OUT, join(OUT, 'ts')];
  if (!run('表を作る', 'node', [...ts, 'create'])) return false;
  const into = (lang: string): string => join(OUT, `${lang}.jsonl`);
  const legs = [
    run('TypeScript', 'node', ts, { into: into('ts') }),
    run('Python', process.env.LIVEDB_PY || 'python3', [join(EXEC, 'run.py'), OUT], { into: into('py') }),
    run('PHP', 'php', [join(EXEC, 'run.php'), OUT], { into: into('php') }),
    run('Go', 'go', ['run', '.', OUT], { cwd: join(OUT, 'go'), into: into('go'), env: { GOFLAGS: '-mod=mod' } }),
    run('Rust', 'cargo', ['run', '--quiet', '--', OUT], { cwd: join(OUT, 'rust'), into: into('rust'), env: { CARGO_TARGET_DIR: join(ROOT, 'rust', 'target') } }),
  ];
  run('表を消す', 'node', [...ts, 'drop']);
  writeFileSync(join(OUT, 'livedb.jsonl'), `${livedb.join('\n')}\n`);
  const reported = run('照らし合わせ', 'node', [
    join(tools, 'matrix-report.mjs'), OUT, '--write', join(OUT, 'table.md'), '--livedb', join(OUT, 'livedb.jsonl'), ...process.argv.filter((a) => a === '--require-complete'),
  ]);
  return reported && legs.every(Boolean);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(runMatrix() ? 0 : 1);
