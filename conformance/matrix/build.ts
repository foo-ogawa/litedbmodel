/**
 * 表の実行に要る物を、出力のフォルダに書く: 手順（`plan.json`）、Go・Rust の呼び出し。生成コードは `gen.ts` が先に作る。
 *
 *   node build.mjs <出力のフォルダ>
 *
 * Go・Rust は入口を名前で引けないので、手順の呼び出しを 1 つずつ書き出す。引数の型は、生成した源（`decl/`）から引く。
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CASES } from './cases';
import { ddl, drop, RESET } from './declare';
import { DIALECTS, type Dialect, type Step, type Value } from './model';

const ROOT = process.cwd();
const OUT = resolve(process.argv[2]);
// 表の置き場。試す相手（ROOT）と別の作業ツリーに在る時は MATRIX_HOME で指す。
const EXEC = join(process.env.MATRIX_HOME ?? join(ROOT, 'conformance', 'matrix'), 'exec');
const GO_MODULE = /^module\s+(\S+)/m.exec(readFileSync(join(ROOT, 'go', 'go.mod'), 'utf8'))![1];
const GO_RT = `${GO_MODULE}/litedbmodel_runtime`;

/** 値を、型が分かる JSON にする: 整数は `{i}`、小数は `{f}`、行は `{o}`。 */
type Wire = null | boolean | string | { i: string } | { f: string } | { o: Record<string, Wire> } | Wire[];
function wire(v: Value): Wire {
  if (typeof v === 'bigint') return { i: String(v) };
  if (typeof v === 'number') return { f: String(v) };
  if (Array.isArray(v)) return v.map(wire);
  if (v !== null && typeof v === 'object') return { o: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, wire(x as Value)])) };
  return v as null | boolean | string;
}

/** 手順から期待値を除いた、実行役が読む形。呼び出しには番号を付ける。 */
interface Call { readonly n: number; readonly entry: string; readonly input: Record<string, Value> }
/** 省いた引数を null で埋めた入力。名前の誤りと、省けない引数の抜けは、ここで止める。 */
type Complete = (entry: string, input: Readonly<Record<string, Value>>) => Record<string, Value>;
function strip(steps: readonly Step[], calls: Call[], complete: Complete): unknown[] {
  return steps.map((s) => {
    if (s.do === 'query') return { do: s.do, sql: s.sql };
    if (s.do === 'tx') return { do: s.do, steps: strip(s.steps, calls, complete) };
    const input = complete(s.entry, s.input);
    calls.push({ n: calls.length, entry: s.entry, input });
    const called = { do: s.do, entry: s.entry, call: calls.length - 1, input: Object.fromEntries(Object.entries(input).map(([k, v]) => [k, wire(v)])) };
    return 'value' in s.expect && s.expect.tsFind !== undefined ? { ...called, find: s.expect.tsFind } : called;
  });
}

// ── 生成した源の型を読む（引数の順と型、Go・Rust の呼び出しを書くため） ──
interface Field { readonly name: string; readonly type: string }
interface Emitted { readonly params: ReadonlyMap<string, readonly Field[]>; readonly records: ReadonlyMap<string, readonly Field[]>; readonly returns: ReadonlyMap<string, string> }
const fieldsOf = (body: string): Field[] => body.split(';').map((f) => f.trim()).filter((f) => f !== '').map((f) => ({ name: f.slice(0, f.indexOf(':')).replace('?', '').trim(), type: f.slice(f.indexOf(':') + 1).trim() }));
/** DB の生成した源（`decl/<dialect>.go.lowered.ts`）の入口と型を読む。 */
function readTypes(dialect: Dialect): Emitted {
  const params = new Map<string, Field[]>();
  const records = new Map<string, Field[]>();
  const returns = new Map<string, string>();
  const source = readFileSync(join(OUT, 'decl', `${dialect}.go.lowered.ts`), 'utf8');
  for (const [, name, body] of source.matchAll(/^(?:export )?interface (\w+) \{([^}]*)\}/gm)) records.set(name, fieldsOf(body));
  for (const [, name, args, returned] of source.matchAll(/^\s*@behavior static (?:async )?(\w+)\(((?:[^()]|\([^()]*\))*)\)\s*:\s*([^{]+?)\s*\{/gm)) {
    params.set(name, args.trim() === '' ? [] : fieldsOf(args.replaceAll(',', ';')));
    returns.set(name, returned);
  }
  return { params, records, returns };
}
const nullable = (t: string): string | undefined => (/ \| null$/.test(t) ? t.replace(/ \| null$/, '') : undefined);
const element = (t: string): string | undefined => (t.endsWith('[]') ? t.slice(0, -2).replace(/^\((.*)\)$/, '$1') : undefined);
const upper = (s: string): string => s[0].toUpperCase() + s.slice(1);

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
  if (el !== undefined) return `${goType(t, pkg)}{${(v as Value[]).map((x) => goValue(x, el, pkg, e)).join(', ')}}`;
  if (typeof v === 'string') return JSON.stringify(v);
  const record = e.records.get(t);
  if (record !== undefined) return `${pkg}.${t}{${record.map((f) => `${upper(f.name)}: ${goValue((v as Record<string, Value>)[f.name], f.type, pkg, e)}`).join(', ')}}`;
  return String(v);
}
function rustValue(v: Value, t: string, mod: string, e: Emitted): string {
  const n = nullable(t);
  if (n !== undefined) return v === null || v === undefined ? 'None' : `Some(${rustValue(v, n, mod, e)})`;
  const el = element(t);
  if (el !== undefined) return `vec![${(v as Value[]).map((x) => rustValue(x, el, mod, e)).join(', ')}]`;
  if (typeof v === 'string') return `${JSON.stringify(v)}.to_string()`;
  if (typeof v === 'bigint') return v === -(2n ** 63n) ? 'i64::MIN' : `${v}i64`;
  if (typeof v === 'number') return `${Number.isInteger(v) && Math.abs(v) < 1e15 ? `${v}.0` : String(v).replace('e+', 'e')}f64`;
  const record = e.records.get(t);
  if (record !== undefined) return `${mod}::${t} { ${record.map((f) => `${f.name}: ${rustValue((v as Record<string, Value>)[f.name], f.type, mod, e)}`).join(', ')} }`;
  return String(v);
}

/** 入口が返す型と、その欄が持つ型。 */
function returned(e: Emitted): Set<string> {
  const seen = new Set<string>();
  const visit = (t: string): void => {
    for (const [name] of t.matchAll(/\w+/g)) {
      if (seen.has(name) || !e.records.has(name)) continue;
      seen.add(name);
      for (const f of e.records.get(name)!) visit(f.type);
    }
  };
  for (const t of e.returns.values()) visit(t);
  return seen;
}

const plan: Record<string, unknown> = {};
const goImports: string[] = [];
let go = '';
let goNames = '';
let rust = '';
const rustTable: string[] = [];
for (const dialect of DIALECTS) {
  const types = readTypes(dialect);
  const calls: Call[] = [];
  const paramsOf = (entry: string): readonly Field[] => {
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
    .map(({ c, i }) => ({ n: i, steps: strip(c.steps(dialect), calls, complete) }));
  plan[dialect] = { ddl: ddl(dialect), drop: drop(dialect), reset: RESET, cases };

  const args = (c: Call, one: (v: Value, t: string) => string): string[] => paramsOf(c.entry).map((p) => one(c.input[p.name], p.type));
  const goPkg = `go_${dialect}`;
  go += `\t"${dialect}": {\n${calls.map((c) => `\t\tfunc(ctx context.Context) (any, error) { return ${goPkg}.${upper(c.entry)}(${['ctx', ...args(c, (v, t) => goValue(v, t, goPkg, types))].join(', ')}) },\n`).join('')}\t},\n`;
  goImports.push(`\t${goPkg} "matrix/${dialect}"`);
  const goSource = readFileSync(join(OUT, 'go', dialect, 'behaviors.go'), 'utf8');
  const pkg = /^package (\w+)/m.exec(goSource)![1];
  for (const [, name, body] of goSource.matchAll(/^type (\w+) struct \{\n([\s\S]*?)^\}/gm)) {
    for (const [, f, wireName] of body.matchAll(/^\t(\w+) .*?\/\/ "(.*)"$/gm)) goNames += `\t${JSON.stringify(`${pkg}.${name}.${f}`)}: ${JSON.stringify(wireName)},\n`;
  }
  // 行の構造体は <dialect>/behaviors.rs（無ければ <dialect>.rs）に、関連のメソッドは <dialect>.rs の impl に在る。
  const rowsFile = join(OUT, 'rust/src', dialect, 'behaviors.rs');
  const top = readFileSync(join(OUT, 'rust/src', `${dialect}.rs`), 'utf8');
  const generated = existsSync(rowsFile) ? readFileSync(rowsFile, 'utf8') : top;
  const relations = new Map<string, [string, string][]>();
  for (const [, name, body] of top.matchAll(/^impl (\w+) \{\n([\s\S]*?)^\}/gm)) {
    const found = [...body.matchAll(/pub fn (\w+)\(&self\) -> Result<(.*?), BehaviorError>/g)].map(([, f, t]): [string, string] => [f, t]);
    if (found.length > 0) relations.set(name, found);
  }
  const printed = returned(types);
  // 呼ぶ関数の戻り値の型（モデルの型は、下げた TypeScript の interface に無い）。
  const structs = new Map([...generated.matchAll(/^pub struct (\w+) \{\n([\s\S]*?)^\}/gm)].map(([, name, body]): [string, string] => [name, body]));
  const reach = (text: string): void => { for (const [word] of text.matchAll(/\w+/g)) if (structs.has(word)) printed.add(word); };
  for (const c of calls) reach(new RegExp(`^pub fn ${c.entry}\\([\\s\\S]*?\\) -> Result<(.*?), BehaviorError>`, 'm').exec(generated)?.[1] ?? '');
  for (const name of printed) { reach(structs.get(name) ?? ''); for (const [, t] of relations.get(name) ?? []) reach(t); }
  for (const [, name, body] of generated.matchAll(/^pub struct (\w+) \{\n([\s\S]*?)^\}/gm)) {
    if (!printed.has(name)) continue; // 入口が返す型と、その関連の型だけ
    const fields = [...body.matchAll(/^\s+pub (\w+): .*?\/\/ "(.*)"$/gm)].filter(([, f]) => f !== '_row').map(([, f, wireName]) => `(${JSON.stringify(wireName)}, self.${f}.show())`);
    const read = (relations.get(name) ?? []).map(([f]) => `(${JSON.stringify(f)}, match self.${f}() { Ok(v) => v.show(), Err(e) => failure(&e) })`);
    rust += `impl Show for ${dialect}::${name} { fn show(&self) -> Json { object(vec![${[...fields, ...read].join(', ')}]) } }\n`;
  }
  rust += `fn call_${dialect}(n: usize) -> Outcome {\n    match n {\n${calls.map((c) => `        ${c.n} => done(${dialect}::${c.entry}(${args(c, (v, t) => rustValue(v, t, dialect, types)).join(', ')})),\n`).join('')}        _ => unreachable!(),\n    }\n}\n`;
  rustTable.push(`        "${dialect}" => call_${dialect}(n),`);
}
writeFileSync(join(OUT, 'plan.json'), JSON.stringify(plan));

// ── Go・Rust の実行役（runtime は、試す相手の物を使う） ──
const goMod = readFileSync(join(ROOT, 'go', 'go.mod'), 'utf8').replace(/^module .*$/m, 'module matrix').replace(/^(\/\/|retract ).*\n/gm, '');
writeFileSync(join(OUT, 'go', 'go.mod'), `${goMod}\nrequire ${GO_MODULE} v2.0.0\n\nreplace ${GO_MODULE} => ${join(ROOT, 'go')}\n`);
copyFileSync(join(ROOT, 'go', 'go.sum'), join(OUT, 'go', 'go.sum'));
copyFileSync(join(EXEC, 'main.go'), join(OUT, 'go', 'main.go'));
writeFileSync(join(OUT, 'go', 'calls.go'), `package main\n\nimport (\n\t"context"\n\n${goImports.join('\n')}\n)\n\nfunc ptr[T any](v T) *T { return &v }\n\ntype entry func(ctx context.Context) (any, error)\n\nvar calls = map[string][]entry{\n${go}}\n\n// names は、構造体の欄の、宣言した列の名前。\nvar names = map[string]string{\n${goNames}}\n`);

const cargo = readFileSync(join(ROOT, 'rust/livedb_runner/Cargo.toml'), 'utf8');
const dependency = (name: string): string => new RegExp(`^${name}\\s*=.*$`, 'm').exec(cargo)?.[0] ?? '';
writeFileSync(join(OUT, 'rust', 'Cargo.toml'), `[workspace]\n\n[package]\nname = "matrix"\nversion = "0.0.0"\nedition = "2021"\npublish = false\n\n[dependencies]\nlitedbmodel_runtime = { path = ${JSON.stringify(join(ROOT, 'rust/litedbmodel_runtime'))}, default-features = false, features = ["livedb"] }\n${dependency('serde_json')}\n`);
if (existsSync(join(ROOT, 'rust', 'Cargo.lock'))) copyFileSync(join(ROOT, 'rust', 'Cargo.lock'), join(OUT, 'rust', 'Cargo.lock'));
copyFileSync(join(EXEC, 'main.rs'), join(OUT, 'rust/src', 'main.rs'));
writeFileSync(join(OUT, 'rust/src', 'calls.rs'), `${rust}pub fn call(dialect: &str, n: usize) -> Outcome {\n    match dialect {\n${rustTable.join('\n')}\n        _ => unreachable!(),\n    }\n}\n`);
const total = (d: Dialect): number => (plan[d] as { cases: unknown[] }).cases.length;
console.log(`matrix: ${DIALECTS.map((d) => `${d} ${total(d)} 件`).join('・')}`);
