#!/usr/bin/env node
/**
 * Published-entry-point smoke (#169).
 *
 * `npm pack --dry-run` lists what goes in the tarball; it never loads any of it. So the package
 * shipped with a main entry that cannot be read AT ALL — `require('litedbmodel')` and
 * `import 'litedbmodel'` both threw ERR_PACKAGE_PATH_NOT_EXPORTED, because `dist/scp/index.js` does
 * `require("behavior-contracts")` and behavior-contracts publishes only an `import` condition. Nothing
 * caught it: vitest reads `src/` through its own ESM pipeline, and `benchmark/` reads `src/` too.
 *
 * This packs the real tarball, installs it into a clean throwaway project, and LOADS every declared
 * subpath both ways. A subpath that is deliberately one-format-only is declared below, so "CJS is not
 * supported here" stays an explicit decision rather than a surprise at a consumer's first require().
 *
 *   node scripts/check-package-entrypoints.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// @implements PUB-3
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
// @implements PUB-3
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

/**
 * subpath → what to run against it, and which module systems must be able to load it.
 *
 * `exercise` is the point. Checking that a named export EXISTS proves almost nothing: the first
 * version of this gate did exactly that, went green, and shipped a `dist/index.mjs` that imported
 * perfectly and then threw `Dynamic require of "better-sqlite3" is not supported` at the first
 * connection — the drivers load with a bare require() the ESM output cannot perform. So the root
 * entry now OPENS A DATABASE AND RUNS A QUERY, and a subpath is only "loads" if it does its job.
 */
// @implements PUB-3
const SUBPATHS = [
  {
    path: '.',
    cjs: true,
    esm: true,
    // Drive the entry far enough to REACH the driver loader without installing a driver. The peer
    // deps are absent here on purpose, so the library must answer with ITS OWN message; a bundle that
    // cannot perform the require answers "Dynamic require of ... is not supported" instead — which is
    // exactly the defect that shipped when this gate only checked that a symbol existed.
    exercise: `
      if (typeof m.column !== 'function' || typeof m.model !== 'function') throw new Error('decorators missing');
      m.DBModel.setConfig({ database: ':memory:', driver: 'sqlite' });
      let reached = '';
      try { await m.Middleware.run(() => m.DBModel.execute('SELECT 1')); reached = 'connected'; }
      catch (e) { reached = String(e && e.message || e); }
      if (/Dynamic require/.test(reached))
        throw new Error('the bundle cannot load its drivers — ' + reached);
      if (!/better-sqlite3/.test(reached) && reached !== 'connected')
        throw new Error('unexpected failure reaching the driver loader: ' + reached);
    `,
  },
  { path: './drivers', cjs: true, esm: true, exercise: `if (typeof m.getSqlBuilder('sqlite').buildInsert !== 'function') throw new Error('no sqlite SqlBuilder');` },
  { path: './scp', cjs: true, esm: true, exercise: `if (typeof m.leafHandlers !== 'function' || typeof m.contextForConnection !== 'function') throw new Error('scp surface missing');` },
];

// @implements PUB-3
function run(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Load `spec` in one module system inside `dir`; return null on success or the error's first line. */
// @implements PUB-3
function load(dir, spec, exercise, mode) {
  const body = `(async () => {${exercise}})().catch((e) => { console.error(e); process.exit(1); });`;
  const src =
    mode === 'cjs'
      ? `const m = require(${JSON.stringify(spec)});\n${body}`
      : `import * as ns from ${JSON.stringify(spec)};\nconst m = ns.DBModel || ns.leafHandlers ? ns : ns.default;\n${body}`;
  const file = join(dir, mode === 'cjs' ? 'probe.cjs' : 'probe.mjs');
  writeFileSync(file, src);
  try {
    run(process.execPath, [file], dir);
    return null;
  } catch (e) {
    // node echoes the offending SOURCE line before the message, and that line contains the word
    // `Error` too — match the message line's `SomeError: …` shape, not any line mentioning Error.
    const out = `${e.stderr ?? ''}${e.stdout ?? ''}`;
    return out.split('\n').find((l) => /^\s*(?:\w*Error)\b.*:/.test(l))?.trim() ?? 'failed with no error line';
  }
}

// @implements PUB-3
const dir = mkdtempSync(join(tmpdir(), 'litedbmodel-entrypoints-'));
// @implements PUB-3
const problems = [];
// @implements PUB-3
try {
  const tarball = run('npm', ['pack', '--silent', '--pack-destination', dir], ROOT).trim().split('\n').pop();
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'entrypoint-smoke', private: true, version: '0.0.0' }));
  run('npm', ['install', '--silent', '--no-audit', '--no-fund', join(dir, tarball)], dir);

  for (const { path, exercise, cjs, esm } of SUBPATHS) {
    const spec = path === '.' ? PKG.name : `${PKG.name}/${path.slice(2)}`;
    for (const [mode, required] of [
      ['cjs', cjs],
      ['esm', esm],
    ]) {
      const err = load(dir, spec, exercise, mode);
      if (required && err) problems.push(`${mode.toUpperCase()} ${spec} — ${err}`);
      if (!required && !err) problems.push(`${mode.toUpperCase()} ${spec} loads, but SUBPATHS declares it unsupported — update the declaration.`);
    }
  }

  // A value made by one entry is the same kind of value to the others.
  const together = `
    const { sql } = drivers.getSqlBuilder('sqlite').buildInsert({ tableName: 't', columns: ['n'], records: [{ n: root.dbRaw('1 + 1') }] });
    if (!sql.includes('1 + 1')) throw new Error('a driver writes a value of the root as ' + sql);
    if (drivers.jsonStringArray(['a']).constructor !== root.dbImmediate('a').constructor) throw new Error('a literal of a driver is of another class to the root');
    if (scp.LimitExceededError !== root.LimitExceededError) throw new Error('the entries fail with errors of their own');
  `;
  for (const mode of ['cjs', 'esm']) {
    const file = join(dir, `together.${mode === 'cjs' ? 'cjs' : 'mjs'}`);
    const names = [['root', PKG.name], ['scp', `${PKG.name}/scp`], ['drivers', `${PKG.name}/drivers`]];
    const imports = names.map(([n, spec]) => (mode === 'cjs' ? `const ${n} = require('${spec}');` : `import * as ${n} from '${spec}';`));
    writeFileSync(file, `${imports.join('\n')}\n${together}`);
    try {
      run(process.execPath, [file], dir);
    } catch (e) {
      const out = `${e.stderr ?? ''}${e.stdout ?? ''}`;
      problems.push(`${mode.toUpperCase()} the entries together — ${out.split('\n').find((l) => /^\s*(?:\w*Error)\b.*:/.test(l))?.trim() ?? 'failed with no error line'}`);
    }
  }

  // The mark of SQL is one object for every entry: a bundle with a copy of its own takes a fragment of another entry for a
  // value, and a generated write of a JSON column takes it as a document.
  for (const file of ['index.cjs', 'generation.cjs', 'scp/index.cjs', 'scp/index.mjs']) {
    if (readFileSync(join(dir, 'node_modules', PKG.name, 'dist', file), 'utf8').includes('litedbmodel.sqlPart')) problems.push(`dist/${file} carries its own copy of one-value: SQL given as a value is not refused across the entries`);
  }

  // typescript is not in the package: only the generation needs it, and says so where it is not installed.
  const generation = load(dir, PKG.name, `await m.generateBehaviors({ source: 'names.ts', behavior: 'Names', dialect: 'sqlite', lang: 'typescript', out: 'gen.ts' });`, 'cjs');
  if (!generation?.includes('generateBehaviors needs the compiler API of TypeScript 5 or 6 (found: none)')) problems.push(`the generation without typescript — ${generation ?? 'it ran: typescript is in the package'}`);

  // What the functions give can be named by a project that writes declarations of its own.
  writeFileSync(join(dir, 'names.ts'), `import * as root from '${PKG.name}';
import * as drivers from '${PKG.name}/drivers';
@root.model('t')
class TModel extends root.DBModel {
  @root.column.bigint({ primaryKey: true }) id!: bigint;
}
export const T = TModel as typeof TModel & root.ColumnsOf<TModel>;
export const either = T.or([[T.id, 1n]], [[T.id, 2n]]);
export const inQuery = T.inSubquery([T.id, T.id], [[T.id, 1n]]);
export const there = T.exists([[T.id, 1n]]);
export const text = root.sql\`\${T.id} > ?\`;
export const raw = root.sql.raw('id');
export const ref = root.sql.ref(T.id);
export const values = [root.dbNull(), root.dbNotNull(), root.dbTrue(), root.dbNow(), root.dbRaw('1'), root.dbDynamic('?', [1]), root.dbImmediate('1'), root.dbCast('1', 'int'), root.dbIn([1]), root.parentRef(T.id)] as const;
export const many = root.hasMany(() => [T.id, T.id], { order: () => T.id.asc() });
export const one = root.belongsTo(() => [T.id, T.id]);
export const column = root.column.text();
export const order = T.id.asc();
export const handler = root.getDBHandler();
export const driver = handler.getDriver();
export const connection = root.getTransactionConnection();
export const ran = (): ReturnType<typeof handler.execute> => handler.execute('SELECT 1');
export const pg = (config: root.DBConfig) => root.createPostgresDriver({ config });
export const read = [root.castToJson('1'), root.castToDatetime('2026-01-01')] as const;
export const found = async () => T.find([[T.id, 1n]]);
export const made = async () => T.create([[T.id, 1n]], { returning: true });
export const ofLog = root.createMiddleware({ execute: (next, s, p) => next(s, p) });
export const builder = drivers.getSqlBuilder('sqlite');
export const literal = drivers.jsonStringArray(['a']);
`);
  try {
    run(process.execPath, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '--declaration', '--emitDeclarationOnly', '--outDir', 'types', '--strict', '--skipLibCheck', '--experimentalDecorators', '--target', 'es2022', '--module', 'node16', '--moduleResolution', 'node16', 'names.ts'], dir);
  } catch (e) {
    problems.push(...`${e.stdout ?? ''}${e.stderr ?? ''}`.trim().split('\n').map((l) => `a type that has no public name — ${l}`));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// @implements PUB-3
if (problems.length === 0) {
  console.log(`✅ every published subpath LOADS AND WORKS (${SUBPATHS.length} × CJS/ESM, clean install of the real tarball; the root entry reaches its driver loader)`);
  process.exit(0);
}
console.error('❌ the published package cannot be loaded as declared:\n');
for (const p of problems) console.error(`  ${p}`);
console.error('\nA tarball whose entry point throws on the consumer\'s first require() ships as broken as no tarball.');
process.exit(1);
