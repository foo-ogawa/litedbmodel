/**
 * The methods of `../declarations.ts` in Go, Python, PHP and Rust, on the three databases: what the runners of
 * `conformance/livedb-run.ts` need to run them, written over a copy of the trees of the languages (`languages.sh`).
 *
 * Does: generates the modules, records what the method with the generated code in its place gives in TypeScript, which
 * `../bound.ts` holds against the method as it is written, and writes the tables by which the runners of Go and Rust call.
 * Does not: use the hooks (`around` is a transaction or none), or hold a value its type has not, which only TypeScript lets through.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { closeAllPools, DBModel, generateBehaviors, Middleware, type DBConfig } from '../../../src';
import { generateModule } from '../../../src/scp/emit/generate';
import { CORPUS_VERSION, encodeValue, type EncodedStatement } from '../../../conformance/harness';
import type { LivedbVector } from '../../../conformance/gen-livedb';
import { mysqlConfig, pgConfig } from '../../helpers/setup';
import { notGenerated, schema } from '../bound';
import { source, type Made } from '../declarations';
import type { Dialect } from '../run-values';

const ROOT = resolve(__dirname, '../../..');
const OUT = resolve(ROOT, process.env.SPEC_MATRIX_LANGUAGES!);
/** What only TypeScript runs: a column the model does not declare has no type, and a value that may be another at each call is not kept. */
const refused = (p: Made['parts']): boolean => p.select === 'alias' || p.filter === 'now' || p.related === 'whereNow';
const { text, made } = source('../../../../src', (parts) => !notGenerated(parts) && !refused(parts));
const apart = source('../../../../src', (parts) => !notGenerated(parts) && refused(parts));
const CONFIGS: Record<Dialect, DBConfig> = { sqlite: { driver: 'sqlite', database: ':memory:' }, postgres: pgConfig, mysql: mysqlConfig };
type Row = Readonly<Record<string, unknown>>;
type Parts = Made['parts'];

const LANGUAGES = {
  python: (d: Dialect) => ({ out: `python/conformance/behaviors_${d}.py`, typesIn: 'conformance' }),
  php: (d: Dialect) => ({ out: `php/conformance/behaviors_${d}.php`, typesIn: `Conformance\\${d}` }),
  go: (d: Dialect) => ({ out: `go/conformance/gen/${d}/behaviors.go` }),
  rust: (d: Dialect) => ({ out: `rust/livedb_runner/src/gen/${d}.rs` }),
} as const;

// ── what a call gives ──────────────────────────────────────────────────────

/** The columns of the type of a row: those the model declares, or those the read selects of them. */
const own = ({ table }: Parts): string[] => ['id', ...(table === 'more' ? [] : ['note']), ...(table === 'less' ? ['gone'] : [])];
const userColumns = (p: Parts): string[] =>
  ({ call: ['id', 'name', 'n'], alias: ['id', 'n'], expression: ['id', 'n', 'name'], model: ['id', 'name', 'status', 'n'] } as Record<string, string[]>)[p.read === 'query' ? 'none' : p.select] ?? [...own(p), 'doc', 'name', 'status', 'n'];
const postColumns = (p: Parts): string[] => (p.related === 'select' ? ['id', 'user_id', 'title'] : [...own(p), 'user_id', 'title']);
/** A document, which is its text in the other languages: a server writes a space after each `:` and `,`. */
const textOf = (doc: unknown, dialect: Dialect): string => {
  const text = JSON.stringify(doc);
  return dialect === 'sqlite' ? text : text.replace(/([:,])/g, '$1 ');
};
/** A column the table has not is null. */
const typed = (row: Row, columns: readonly string[], dialect: Dialect): Row =>
  Object.fromEntries(columns.map((c) => [c, c === 'doc' && row[c] != null ? textOf(row[c], dialect) : row[c] ?? null]));

async function given(value: unknown, m: Made, dialect: Dialect): Promise<unknown> {
  if (Array.isArray(value)) return Promise.all(value.map((v) => given(v, m, dialect)));
  if (value instanceof DBModel) {
    const row = value as unknown as Row;
    if (m.relation === undefined) return typed(row, userColumns(m.parts), dialect);
    const related = (await row[m.relation]) as Row | Row[] | null;
    const child = (r: Row): Row => typed(r, postColumns(m.parts), dialect);
    return { ...typed(row, userColumns(m.parts), dialect), [m.relation]: Array.isArray(related) ? related.map(child) : related && child(related) };
  }
  if (typeof value === 'object' && value !== null && 'values' in value) {
    const { key, values } = value as { key: readonly { columnName: string }[]; values: unknown };
    return { key: key.map((k) => k.columnName), values };
  }
  return value ?? null;
}

/** An argument without the fields its type has not. */
const declared = (v: unknown, p: Parts): unknown =>
  Array.isArray(v) ? v.map((x) => declared(x, p))
    : v === null || typeof v !== 'object' ? v
      : Object.fromEntries(Object.entries(v).filter(([k, x]) => x !== undefined && k !== 'more' && !(p.value === 'more' && k === 'status')).map(([k, x]) => [k, declared(x, p)]));

/** What is left in the tables: of a document, which a server writes in its own way, the fields it has. */
const LEFT = "SELECT id, n, name, status, note, CASE WHEN CAST(doc AS CHAR(200)) LIKE '%\"a\"%' THEN 1 ELSE 0 END AS has_a FROM sm_users ORDER BY id";

async function vectors(dialect: Dialect): Promise<LivedbVector[]> {
  const sent: EncodedStatement[] = [];
  const none = (): void => undefined;
  const debug = (line: string, params?: unknown): void => {
    if (/^SQL: (?!\s*(BEGIN|START|COMMIT|ROLLBACK|SET)\b)/i.test(line)) sent.push({ sql: line.slice(5), params: (params as unknown[]).map(encodeValue) });
  };
  DBModel.setConfig(CONFIGS[dialect], { logger: { debug, info: none, warn: none, error: none } });
  const dir = resolve(__dirname, '../made', `languages-${dialect}`);
  mkdirSync(dir, { recursive: true });
  try {
    const repo = join(dir, 'repo.ts');
    writeFileSync(repo, text);
    const spec = { source: repo, behavior: 'Matrix', dialect, leafImport: resolve(ROOT, 'src/scp/leaf-transport.js') };
    for (const [lang, at] of Object.entries(LANGUAGES)) {
      const { out, ...types } = at(dialect);
      await generateModule({ ...spec, lang: lang as keyof typeof LANGUAGES, ...types }, join(OUT, out));
    }
    const alone = join(dir, 'refused.ts');
    writeFileSync(alone, apart.text);
    for (const [lang, at] of Object.entries(LANGUAGES)) {
      const { out: _, ...types } = at(dialect);
      const told = await generateModule({ ...spec, source: alone, lang: lang as keyof typeof LANGUAGES, ...types }, join(dir, `refused-${lang}`)).then(() => '', (e: Error) => e.message);
      const names = new Set([...told.matchAll(/Matrix\.(\w+)/g)].map((m) => m[1]));
      expect(apart.made.filter((m) => !names.has(m.name)).map((m) => m.name), `${lang} on ${dialect} generates what it cannot`).toEqual([]);
    }
    const { Matrix: methods } = (await import(repo)) as { Matrix: Record<string, (...args: unknown[]) => Promise<unknown>> };
    const written = { ...Object.fromEntries(made.map(({ name }) => [name, methods[name]])) };
    await generateBehaviors({ ...spec, lang: 'typescript', out: join(dir, 'bound.ts'), runtimeImport: resolve(ROOT, 'src/index.js') });
    await import(join(dir, 'bound.ts'));
    const all: LivedbVector[] = [];
    for (const m of made) {
      if (methods[m.name] === written[m.name]) throw new Error(`${m.name} is not generated`);
      const inside = 'write' in m.parts ? m.parts.around !== 'outside' : m.parts.around === 'transaction';
      for (const [i, call] of m.calls.entries()) {
        const args = call.map((v) => declared(v, m.parts));
        all.push(await Middleware.run(async () => {
          for (const s of schema(dialect)) await DBModel.execute(s);
          sent.length = 0;
          const run = async (): Promise<unknown> => given(await methods[m.name](...args), m, dialect);
          let statements: EncodedStatement[] = [];
          const counted = async (): Promise<unknown> => run().finally(() => { statements = [...sent]; });
          const result = await (inside ? DBModel.transaction(counted, { retryOnError: false }) : counted()).catch(() => ({ $fails: true }));
          const parts = Object.entries(m.parts).filter(([, v]) => v !== 'none' && v !== 'same').map(([k, v]) => `${k}=${v}`).join(' ');
          return {
            name: `${m.name} ${i} (${parts}) [${dialect}]`, dialect, entry: m.name,
            input: encodeValue(Object.fromEntries(m.takes.map((name, at) => [name, args[at]] as const).filter(([, v]) => v !== undefined))),
            expectedStatements: statements, expectedResult: encodeValue(result),
            ...(inside ? { expectedDbState: [{ query: LEFT, rows: encodeValue((await DBModel.execute(LEFT)).rows) }] } : {}),
          };
        }));
      }
    }
    return all;
  } finally {
    await closeAllPools();
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── the tables by which the runners call ─────────────────────────────────

/** `file` of the copy, with what `block` matches replaced. */
function put(file: string, block: RegExp, by: string): void {
  const path = join(OUT, file);
  const before = readFileSync(path, 'utf8');
  if (!block.test(before)) throw new Error(`${file} has no ${String(block)}`);
  writeFileSync(path, before.replace(block, () => by));
}

function goTable(): void {
  const of = (m: Made): string => {
    const name = m.name[0].toUpperCase() + m.name.slice(1);
    return `\t${JSON.stringify(m.name)}: {lite.${name}, pg.${name}, my.${name}, []string{${m.takes.map((t) => JSON.stringify(t)).join(', ')}}},\n`;
  };
  put('go/conformance/livedb/livedb_runner.go', /^var dispatch = map\[string\]entry\{\n[^]*?^\}\n/m, `var dispatch = map[string]entry{\n${made.map(of).join('')}}\n`);
}

/** Rust has no reflection: the table names the fields of each type, which are read from the generated module. */
function rustTable(): void {
  const gen = ['gen/sqlite.rs', 'gen/sqlite/behaviors.rs'].map((f) => readFileSync(join(OUT, 'rust/livedb_runner/src', f), 'utf8')).join('\n');
  const structs = [...gen.matchAll(/pub struct (\w+) \{([^}]*)\}/g)].map(([, name, body]) => ({ name, fields: [...body.matchAll(/pub (\w+):/g)].map((f) => f[1]).filter((f) => f !== '_row') }));
  const known = [...new Map(structs.filter((s) => s.fields.length > 0).map((s) => [s.name, s])).values()];
  const relations = new Map([...gen.matchAll(/^impl (\w+) \{\n([^]*?)^\}/gm)].map(([, name, body]) => [name, [...body.matchAll(/^    pub fn (rel)\(/gm)].map((r) => r[1])]));
  const taken = [...gen.matchAll(/pub fn \w+\(([^)]*)\)/g)].map(([, args]) => args).join(' ');
  const rows = known.map((s) => `                    ${s.name} { ${s.fields.join(', ')}${relations.get(s.name)?.length ? ` ; ${relations.get(s.name)!.join(', ')}` : ''} }\n`);
  const inputs = known.filter((s) => new RegExp(`\\b${s.name}\\b`).test(taken) || s.name === 'Doc').map((s) => `                    ${s.name} { ${s.fields.join(', ')} }\n`);
  const main = 'rust/livedb_runner/src/main.rs';
  const block = (name: string): RegExp => new RegExp(`^                ${name}! \\{\\n[^]*?^                \\}\\n`, 'm');
  put(main, block('impl_to_compare'), `                impl_to_compare! {\n${rows.join('')}                }\n`);
  put(main, block('impl_from_input'), `                impl_from_input! {\n${inputs.join('')}                }\n`);
  put(main, block('entries'), `                entries! {\n${made.map((m) => `                    ${m.name}(${m.takes.join(', ')})\n`).join('')}                }\n`);
}

describe('the methods in the other languages', () => {
  afterAll(async () => { await closeAllPools(); });
  it('are written, with what they are to give', async () => {
    const all: LivedbVector[] = [];
    for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) all.push(...(await vectors(dialect)));
    goTable();
    rustTable();
    const ownSchema = Object.fromEntries((['sqlite', 'postgres', 'mysql'] as const).map((d) => [d, schema(d)]));
    writeFileSync(join(OUT, 'conformance/vectors-livedb/livedb.json'), JSON.stringify({ suite: 'livedb', corpusVersion: CORPUS_VERSION, note: 'test/spec-matrix/full/languages.run.ts', schema: [], ownSchema, vectors: all }, null, 1));
    const fails = all.filter((v) => JSON.stringify(v.expectedResult) === '{"$fails":true}').length;
    console.log(`${made.length} methods, ${all.length} calls on three databases, of which ${fails} fail`);
    expect(all.length).toBeGreaterThan(0);
  }, 300_000);
});
