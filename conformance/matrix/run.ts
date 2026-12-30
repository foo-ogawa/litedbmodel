/**
 * 値の往復の表の実行: 生成 → 表を作る → 5 言語の実行役 → 照らす。違う値・未実行が在れば失敗する。
 *
 *   tsx conformance/matrix/run.ts                 全部の段（5 言語の道具が 1 台にそろっている時）
 *   tsx conformance/matrix/run.ts <段...>         段の指定。build・create・ts・py・php・go・rust・drop・report
 *
 * 段の指定は、言語の道具が別々のコンテナに在る時のため。
 * 出力は `MATRIX_OUT`（省くと `conformance/.generated-livedb/matrix`）。実 DB（PostgreSQL・MySQL）が要る。
 */
import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const OUT = resolve(process.env.MATRIX_OUT ?? join(ROOT, 'conformance', '.generated-livedb', 'matrix'));
const TOOLS = join(OUT, 'tools');
const EXEC = join(HERE, 'exec');
const TSCONFIG = join(OUT, 'tsconfig.json');
const DIALECTS = ['sqlite', 'postgres', 'mysql'] as const;
const ENV = { MATRIX_HOME: HERE, MATRIX_TARGET: ROOT };

/** `src/` は CommonJS のパッケージの下にあるので、ESM だけの behavior-contracts を読めるように束ねる。 */
function bundle(entry: string, outfile: string, alias: Record<string, string> = {}): void {
  buildSync({
    entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'error', tsconfig: TSCONFIG,
    alias: { '@target': ROOT, ...alias }, nodePaths: [join(ROOT, 'node_modules')], define: { __dirname: JSON.stringify(join(ROOT, 'test', 'helpers')) },
    external: ['better-sqlite3', 'pg', 'mysql2', 'mysql2/promise', 'behavior-contracts', 'typescript', 'libpg-query', 'esbuild'],
    banner: { js: "import { createRequire as _createRequire } from 'node:module'; const require = _createRequire(import.meta.url);" },
  });
}

/** 1 つの命令を流す。`into` があれば、標準出力をそのファイルに足す。 */
function run(what: string, command: string, args: readonly string[], options: { cwd?: string; into?: string; env?: Record<string, string> } = {}): boolean {
  const started = Date.now();
  const file = options.into === undefined ? undefined : openSync(options.into, 'a');
  const p = spawnSync(command, args, { cwd: options.cwd ?? ROOT, env: { ...process.env, ...ENV, ...options.env }, stdio: ['ignore', file ?? 'inherit', 'inherit'] });
  if (file !== undefined) closeSync(file);
  const ok = p.error === undefined && p.status === 0;
  console.log(`  [${ok ? 'OK  ' : 'FAIL'}] ${what}（${((Date.now() - started) / 1000).toFixed(1)} 秒）${p.error === undefined ? '' : ` ${p.error.message}`}`);
  return ok;
}

const exec = (dialect: string): string => join(TOOLS, `run-${dialect}.mjs`);

function build(): boolean {
  // Nothing generated before is run again: each build starts from nothing.
  for (const made of ['tools', 'decl', 'ts', 'py', 'php', 'go', 'rust']) rmSync(join(OUT, made), { recursive: true, force: true });
  mkdirSync(TOOLS, { recursive: true });
  // The generator takes the Go import path from the `go.mod` above its output; `build.ts` writes the whole one.
  mkdirSync(join(OUT, 'go'), { recursive: true });
  writeFileSync(join(OUT, 'go', 'go.mod'), 'module matrix\n');
  // Read as CommonJS wherever the folder is: under conformance/ a `.ts` is an ES module.
  writeFileSync(join(OUT, 'package.json'), '{ "type": "commonjs" }\n');
  writeFileSync(TSCONFIG, JSON.stringify({ compilerOptions: { experimentalDecorators: true }, include: [`${OUT}/**/*`, `${ROOT}/src/**/*`, `${ROOT}/conformance/**/*`] }));
  bundle(join(HERE, 'gen.ts'), join(TOOLS, 'gen.mjs'));
  const tsx = join(ROOT, 'node_modules', '.bin', 'tsx');
  const generated = DIALECTS.every((d) =>
    run(`生成 ${d}`, 'node', [tsx, '--tsconfig', TSCONFIG, join(TOOLS, 'gen.mjs'), OUT, d], { env: { NODE_PATH: join(ROOT, 'node_modules'), NODE_OPTIONS: '--conditions=import' } }));
  if (!generated) return false;
  bundle(join(HERE, 'build.ts'), join(TOOLS, 'build.mjs'));
  bundle(join(HERE, 'report.ts'), join(TOOLS, 'report.mjs'));
  if (!run('実行役を作る', 'node', [join(TOOLS, 'build.mjs'), OUT])) return false;
  for (const d of DIALECTS) {
    const entry = join(OUT, 'ts', `entry-${d}.ts`);
    writeFileSync(entry, [
      `export * as gen from './${d}';`,
      `export { MxValue } from '../decl/${d}';`,
      `export { leaves, results } from './${d}.results';`,
    ].join('\n') + '\n');
    bundle(join(EXEC, 'run.ts'), exec(d), { '@entry': entry });
  }
  return true;
}

/** 言語ごとの実行役。結果は `<段>.jsonl`。 */
function leg(name: string): boolean {
  const into = join(OUT, `${name}.jsonl`);
  writeFileSync(into, '');
  switch (name) {
    case 'ts':
      return DIALECTS.map((d) => run(`TypeScript ${d}`, 'node', [exec(d), OUT, d], { into })).every(Boolean);
    case 'py':
      return run('Python', process.env.LIVEDB_PY || 'python3', [join(EXEC, 'run.py'), OUT], { into });
    case 'php':
      return run('PHP', 'php', [join(EXEC, 'run.php'), OUT], { into });
    case 'go':
      return run('Go', 'go', ['run', '.', OUT], { cwd: join(OUT, 'go'), into, env: { GOFLAGS: `${process.env.GOFLAGS ?? ''} -mod=mod`.trim() } });
    default:
      return run('Rust', 'cargo', ['run', '--quiet', '--manifest-path', join(OUT, 'rust', 'Cargo.toml'), '--', OUT], {
        into, env: { CARGO_TARGET_DIR: join(ROOT, 'rust', 'target', 'matrix'), CARGO_PROFILE_DEV_DEBUG: '0', CARGO_INCREMENTAL: '0' },
      });
  }
}

const LEGS = ['ts', 'py', 'php', 'go', 'rust'];

function stage(name: string): boolean {
  if (LEGS.includes(name)) return leg(name);
  switch (name) {
    case 'build':
      return build();
    case 'create':
    case 'drop':
      return run(name === 'create' ? '表を作る' : '表を消す', 'node', [exec('postgres'), OUT, 'postgres', name]);
    case 'report':
      return run('照らし合わせ', 'node', [join(TOOLS, 'report.mjs'), OUT]);
    default:
      throw new Error(`段の名前が違う: ${name}`);
  }
}

/** 全部の段。生成か表の作成が失敗したら、そこで終わる。 */
export function runMatrix(): boolean {
  if (!stage('build') || !stage('create')) return false;
  const legs = LEGS.map(stage);
  const dropped = stage('drop');
  return stage('report') && dropped && legs.every(Boolean);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const stages = process.argv.slice(2);
  process.exit((stages.length === 0 ? runMatrix() : stages.map(stage).every(Boolean)) ? 0 : 1);
}
