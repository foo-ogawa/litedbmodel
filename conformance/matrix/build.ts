/**
 * 表の実行に要る物を、出力のフォルダに書く: 5 言語 × 3 つの DB の生成コード、手順（`plan.json`）、Go・Rust の呼び出し。
 *
 *   node build.mjs <出力のフォルダ>
 *
 * 生成コードは、宣言から毎回作る（リポジトリには入れない）。Go・Rust は入口を名前で引けないので、手順の
 * 呼び出しを 1 つずつ書き出す。
 */
import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { emitBehaviorModule } from '../../src/scp/index';
import { CASES } from './cases';
import { ddl, drop, RESET, specFor } from './declare';
import { DIALECTS, exceptOf, LANGS, type Dialect, type Step, type Value } from './model';
import { handWritten, SQLITE_SITE, withHandWritten } from './routes';

const ROOT = process.cwd();
const OUT = resolve(process.argv[2]);
const EXEC = join(ROOT, 'conformance', 'matrix', 'exec');
const GO_MODULE = /^module\s+(\S+)/m.exec(readFileSync(join(ROOT, 'go', 'go.mod'), 'utf8'))![1];
const GO_RT = `${GO_MODULE}/litedbmodel_runtime`;

/** 値を、型が分かる JSON にする: 整数は `{i}`、小数は `{f}`、行は `{o}`。 */
type Wire = null | boolean | string | { i: string } | { f: string } | { o: Record<string, Wire> } | Wire[];
function wire(v: Value): Wire {
  if (typeof v === 'bigint') return { i: String(v) };
  if (typeof v === 'number') return { f: Object.is(v, -0) ? '-0' : String(v) };
  if (Array.isArray(v)) return v.map(wire);
  if (v !== null && typeof v === 'object') return { o: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, wire(x as Value)])) };
  return v as null | boolean | string;
}

/** 手順から期待値を除いた、実行役が読む形。呼び出しには番号を付ける。 */
interface Call { readonly n: number; readonly entry: string; readonly input: Record<string, Value>; readonly share?: { readonly field: string; readonly column: string } }
/** 省いた引数を null で埋めた入力。名前の誤りと、省けない引数の抜けは、ここで止める。 */
type Complete = (entry: string, input: Readonly<Record<string, Value>>) => Record<string, Value>;
function strip(steps: readonly Step[], calls: Call[], complete: Complete): unknown[] {
  const one = (entry: string, given: Readonly<Record<string, Value>>): unknown => {
    const input = complete(entry, given);
    calls.push({ n: calls.length, entry, input });
    return { entry, call: calls.length - 1, input: Object.fromEntries(Object.entries(input).map(([k, v]) => [k, wire(v)])) };
  };
  return steps.map((s) => {
    if (s.do === 'sql' || s.do === 'query') return { do: s.do, sql: s.sql };
    if (s.do === 'tx') return { do: 'tx', end: s.end, connection: s.connection ?? null, steps: strip(s.steps, calls, complete) };
    if (s.do === 'ownTx') return { do: 'ownTx', end: s.end, steps: strip(s.steps, calls, complete) };
    if (s.do === 'watch') return { do: 'watch', refuse: s.refuse ?? null, steps: strip(s.steps, calls, complete) };
    if (s.do === 'together') return { do: 'together', calls: s.calls.map((c) => one(c.entry, c.input)) };
    const called = { do: s.do, ...(one(s.entry, s.input) as object) };
    if (s.do !== 'share') return called;
    const share = { field: s.field, column: s.column };
    calls[calls.length - 1] = { ...calls[calls.length - 1], share };
    return { ...called, ...share };
  });
}

// ── 生成した源の型を読む（Go・Rust の呼び出しを書くため） ──
interface Emitted { readonly params: ReadonlyMap<string, readonly { name: string; type: string }[]>; readonly records: ReadonlyMap<string, readonly { name: string; type: string }[]> }
function readTypes(source: string, endpoints: readonly { name: string; params: readonly { name: string; type: string }[] }[]): Emitted {
  const records = new Map<string, { name: string; type: string }[]>();
  for (const [, name, body] of source.matchAll(/interface (\w+) \{([^}]*)\}/g)) {
    records.set(name, body.split(';').map((f) => f.trim()).filter((f) => f !== '').map((f) => ({ name: f.slice(0, f.indexOf(':')).trim(), type: f.slice(f.indexOf(':') + 1).trim() })));
  }
  return { params: new Map(endpoints.map((e) => [e.name, e.params])), records };
}
const nullable = (t: string): string | undefined => (/ \| null$/.test(t) ? t.replace(/ \| null$/, '') : undefined);
const element = (t: string): string | undefined => (t.endsWith('[]') ? t.slice(0, -2).replace(/^\((.*)\)$/, '$1') : undefined);
const upper = (s: string): string => s[0].toUpperCase() + s.slice(1);
const snake = (s: string): string => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** 64 bit に入らない整数。Go・Rust には渡せないので、その手順は流さず、呼び出しには 0 を書く。 */
const int64 = (v: bigint): bigint => (v === BigInt.asIntN(64, v) ? v : 0n);

function goType(t: string, pkg: string): string {
  const n = nullable(t);
  if (n !== undefined) return `*${goType(n, pkg)}`;
  const e = element(t);
  if (e !== undefined) return `[]${goType(e, pkg)}`;
  return ({ Int: 'int64', Float: 'float64', string: 'string', boolean: 'bool' } as Record<string, string>)[t] ?? `${pkg}.${t}`;
}
function goValue(v: Value, t: string, pkg: string, e: Emitted): string {
  const n = nullable(t);
  if (n !== undefined) return v === null || v === undefined ? 'nil' : `ptr[${goType(n, pkg)}](${goValue(v, n, pkg, e)})`;
  const el = element(t);
  if (el !== undefined && v === null) return `${goType(t, pkg)}(nil)`;
  if (el !== undefined) return `${goType(t, pkg)}{${(v as Value[]).map((x) => goValue(x, el, pkg, e)).join(', ')}}`;
  if (typeof v === 'string') return JSON.stringify(v);
  const record = e.records.get(t);
  if (record !== undefined) return `${pkg}.${t}{${record.map((f) => `${upper(f.name)}: ${goValue((v as Record<string, Value>)[f.name], f.type, pkg, e)}`).join(', ')}}`;
  if (typeof v === 'bigint') return String(int64(v));
  if (Object.is(v, -0)) return '-zero'; // 定数の -0 は 0 になる
  return String(v);
}
function rustValue(v: Value, t: string, mod: string, e: Emitted): string {
  const n = nullable(t);
  if (n !== undefined) return v === null || v === undefined ? 'None' : `Some(${rustValue(v, n, mod, e)})`;
  const el = element(t);
  if (el !== undefined && v === null) return 'Vec::new()'; // 無い一覧の手順は、Rust では流さない
  if (el !== undefined) return `vec![${(v as Value[]).map((x) => rustValue(x, el, mod, e)).join(', ')}]`;
  if (typeof v === 'string') return `${JSON.stringify(v)}.to_string()`;
  if (typeof v === 'bigint') return v === -(2n ** 63n) ? 'i64::MIN' : `${int64(v)}i64`;
  if (Object.is(v, -0)) return '-0.0f64';
  if (typeof v === 'number') return `${Number.isInteger(v) && Math.abs(v) < 1e15 ? `${v}.0` : String(v).replace('e+', 'e')}f64`;
  const record = e.records.get(t);
  if (record !== undefined) return `${mod}::${t} { ${record.map((f) => `${snake(f.name)}: ${rustValue((v as Record<string, Value>)[f.name], f.type, mod, e)}`).join(', ')} }`;
  return String(v);
}

/** 入口の引数。字は、借りて渡す。 */
const rustArg = (v: Value, t: string, mod: string, e: Emitted): string => (typeof v !== 'string' ? rustValue(v, t, mod, e) : nullable(t) === undefined ? JSON.stringify(v) : `Some(${JSON.stringify(v)})`);

/** 手順 `share` は、書き換えてから 2 行目を読む。型が要るので、ここで書き出す。 */
const rustCall = (c: Call, called: string): string => (c.share === undefined ? `done(${called}.await)` : `${called}.await.map(|mut r| { r[0].${snake(c.share.field)}.as_mut().unwrap().${snake(c.share.column)} = Some("changed".to_string()); r[1].${snake(c.share.field)}.as_ref().unwrap().${snake(c.share.column)}.show() })`);

/** 生成コードは 15 本あり、互いに独立しているので、同時に作る。 */
const running: Promise<unknown>[] = [];
function bc(source: string, behavior: string, lang: string, out: string, flags: readonly string[]): void {
  running.push(promisify(execFile)(join(ROOT, 'node_modules/.bin/bc'), ['generate', '--lang', lang, '--from', source, '--behavior', behavior, '--out', out, ...flags], { cwd: ROOT }));
}

rmSync(OUT, { recursive: true, force: true });
for (const d of ['ts', 'py', 'php', 'go', 'rust/src']) mkdirSync(join(OUT, d), { recursive: true });

const plan: Record<string, unknown> = {};
let go = `package main\n\nimport (\n\t"context"\n\n${DIALECTS.map((d) => `\t"matrix/${d}"\n`).join('')})\n\nfunc ptr[T any](v T) *T { return &v }\n\nvar zero float64\n\ntype entry func(ctx context.Context) (any, error)\n\nvar calls = map[string][]entry{\n`;
let rust = '';
let goNames = '\t"wire.WriteSummary.Changes": "changes",\n\t"wire.WriteSummary.LastInsertRowid": "lastInsertRowid",\n';
const rustTable: string[] = [];
const made = DIALECTS.map((dialect) => {
  const spec = specFor(dialect);
  const endpoints = emitBehaviorModule(spec);
  const emitted = { source: withHandWritten(endpoints.source, dialect), endpoints: [...endpoints.endpoints, ...handWritten(dialect)] };
  const source = join(OUT, `${dialect}.ts`);
  writeFileSync(source, emitted.source);
  mkdirSync(join(OUT, 'go', dialect), { recursive: true });
  bc(source, spec.behavior, 'typescript-typed', join(OUT, 'ts', `${dialect}.ts`), ['--runtime-import', 'behavior-contracts/runtime']);
  bc(source, spec.behavior, 'python-native', join(OUT, 'py', `matrix_${dialect}.py`), []);
  bc(source, spec.behavior, 'php-native', join(OUT, 'php', `${dialect}.php`), []);
  bc(source, spec.behavior, 'go-typed-native', join(OUT, 'go', dialect, 'behaviors.go'), ['--runtime-import', GO_RT, '--shared-types-import', `${GO_RT}/wire`]);
  bc(source, spec.behavior, 'rust-typed-native', join(OUT, 'rust/src', `${dialect}.rs`), ['--runtime-import', 'litedbmodel_runtime', '--shared-types-import', 'litedbmodel_runtime']);

  return { dialect, spec, emitted };
});
await Promise.all(running);
for (const { dialect, spec, emitted } of made) {
  const types = readTypes(emitted.source, emitted.endpoints);
  const calls: Call[] = [];
  const paramsOf = (entry: string): readonly { name: string; type: string }[] => {
    const params = types.params.get(entry);
    if (params === undefined) throw new Error(`${dialect}: 入口 ${entry} が無い`);
    return params;
  };
  const complete: Complete = (entry, input) => {
    for (const name of Object.keys(input)) if (!paramsOf(entry).some((p) => p.name === name)) throw new Error(`${dialect}: 入口 ${entry} に引数 ${name} は無い`);
    return Object.fromEntries(paramsOf(entry).map((p) => {
      if (input[p.name] === undefined && nullable(p.type) === undefined) throw new Error(`${dialect}: 入口 ${entry} の引数 ${p.name} が無い`);
      return [p.name, input[p.name] ?? null];
    }));
  };
  const cases = CASES.map((c, i) => ({ c, i })).filter(({ c }) => (c.on ?? DIALECTS).includes(dialect))
    .map(({ c, i }) => ({ n: i, except: LANGS.filter((l) => exceptOf(c.except, l, dialect) !== undefined), maxPool: c.maxPool ?? null, routes: c.routes === true, plain: c.plain === true, steps: strip(c.steps(dialect), calls, complete) }));
  plan[dialect] = { ddl: ddl(dialect), drop: drop(dialect), reset: RESET, site: SQLITE_SITE, cases };

  const args = (c: Call, one: (v: Value, t: string) => string): string[] => paramsOf(c.entry).map((p) => one(c.input[p.name], p.type));
  const goPkg = spec.behavior.toLowerCase();
  go += `\t"${dialect}": {\n${calls.map((c) => `\t\tfunc(ctx context.Context) (any, error) { return ${goPkg}.${upper(c.entry)}(${['ctx', ...args(c, (v, t) => goValue(v, t, goPkg, types))].join(', ')}) },\n`).join('')}\t},\n`;
  const goSource = readFileSync(join(OUT, 'go', dialect, 'behaviors.go'), 'utf8');
  for (const [, name, body] of goSource.matchAll(/^type (\w+) struct \{\n([\s\S]*?)^\}/gm)) {
    for (const [, f, wireName] of body.matchAll(/^\t(\w+) .*?\/\/ "(.*)"$/gm)) goNames += `\t${JSON.stringify(`${goPkg}.${name}.${f}`)}: ${JSON.stringify(wireName)},\n`;
  }
  const generated = readFileSync(join(OUT, 'rust/src', `${dialect}.rs`), 'utf8');
  for (const [, name, body] of generated.matchAll(/^pub struct (\w+) \{\n([\s\S]*?)^\}/gm)) {
    if (!/Row(_|$)/.test(name)) continue; // 入口が返す型だけ
    rust += `impl Show for ${dialect}::${name} { fn show(&self) -> Json { object(vec![${[...body.matchAll(/^\s+pub (\w+): .*?\/\/ "(.*)"$/gm)].map(([, f, wireName]) => `(${JSON.stringify(wireName)}, self.${f}.show())`).join(', ')}]) } }\n`;
  }
  rust += `fn call_${dialect}(n: usize) -> BoxFuture<'static, Outcome> {\n    const CALLS: &[fn() -> BoxFuture<'static, Outcome>] = &[\n${calls.map((c) => `        || Box::pin(async { ${rustCall(c, `${dialect}::${snake(c.entry)}(${args(c, (v, t) => rustArg(v, t, dialect, types)).join(', ')})`)} }),\n`).join('')}    ];\n    CALLS[n]()\n}\n`;
  rustTable.push(`        "${dialect}" => call_${dialect}(n),`);
}
writeFileSync(join(OUT, 'plan.json'), JSON.stringify(plan));

// ── Go・Rust の実行役（runtime は、このリポジトリの物を使う） ──
const goMod = readFileSync(join(ROOT, 'go', 'go.mod'), 'utf8').replace(/^module .*$/m, 'module matrix').replace(/^(\/\/|retract ).*\n/gm, '');
writeFileSync(join(OUT, 'go', 'go.mod'), `${goMod}\nrequire ${GO_MODULE} v2.0.0\n\nreplace ${GO_MODULE} => ${join(ROOT, 'go')}\n`);
copyFileSync(join(ROOT, 'go', 'go.sum'), join(OUT, 'go', 'go.sum'));
copyFileSync(join(EXEC, 'main.go'), join(OUT, 'go', 'main.go'));
for (const d of DIALECTS) go = go.replace(`\t"matrix/${d}"`, `\tmatrix${d} "matrix/${d}"`);
writeFileSync(join(OUT, 'go', 'calls.go'), `${go}}\n\n// names は、構造体の欄の、宣言した列の名前。\nvar names = map[string]string{\n${goNames}}\n`);

const dependency = (name: string): string => new RegExp(`^${name}\\s*=.*$`, 'm').exec(readFileSync(join(ROOT, 'rust/livedb_runner/Cargo.toml'), 'utf8'))![0];
writeFileSync(join(OUT, 'rust', 'Cargo.toml'), `[workspace]\n\n[package]\nname = "matrix"\nversion = "0.0.0"\nedition = "2021"\npublish = false\n\n[dependencies]\nlitedbmodel_runtime = { path = ${JSON.stringify(join(ROOT, 'rust/litedbmodel_runtime'))}, default-features = false, features = ["livedb"] }\n${dependency('behavior-contracts')}\n${dependency('serde_json')}\n${dependency('tokio').replace(', optional = true', '')}\n`);
copyFileSync(join(ROOT, 'rust', 'Cargo.lock'), join(OUT, 'rust', 'Cargo.lock'));
copyFileSync(join(EXEC, 'main.rs'), join(OUT, 'rust/src', 'main.rs'));
writeFileSync(join(OUT, 'rust/src', 'calls.rs'), `${rust}pub fn call(dialect: &str, n: usize) -> BoxFuture<'static, Outcome> {\n    match dialect {\n${rustTable.join('\n')}\n        _ => unreachable!(),\n    }\n}\n`);
const total = (d: Dialect): number => (plan[d] as { cases: unknown[] }).cases.length;
console.log(`matrix: ${DIALECTS.map((d) => `${d} ${total(d)} 件`).join('・')}`);
