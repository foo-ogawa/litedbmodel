/**
 * Every two ways to declare a read or a write, met in one method (`declarations.ts`), run as it is written and with the
 * generated code in its place, over the same tables. The same: the value with every column of it, its JSON, the
 * failure, the rows left, and of the statements the number, the order, the kind and the tables; their text may differ.
 * Beside that, a condition left out by SKIP gives what the method without that condition gives.
 *
 * A method for which no code is generated is as it is written both times: it is counted apart, with why, and is no agreement.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { closeAllPools, DBModel, generateBehaviors, Middleware, type DBConfig } from '../../src';
import { source, type Made } from './declarations';
import type { Dialect } from './run-values';

const ROOT = resolve(__dirname, '../..');
const { text, made } = source('../../../../src');
type Method = (...args: unknown[]) => Promise<unknown>;
type Next = (...args: unknown[]) => Promise<unknown>;
const TYPES: Record<Dialect, { readonly key: string; readonly text: string; readonly doc: string }> = {
  sqlite: { key: 'INTEGER PRIMARY KEY AUTOINCREMENT', text: 'TEXT', doc: 'TEXT' }, postgres: { key: 'BIGSERIAL PRIMARY KEY', text: 'TEXT', doc: 'JSONB' },
  mysql: { key: 'BIGINT AUTO_INCREMENT PRIMARY KEY', text: 'VARCHAR(50)', doc: 'JSON' },
};
export const schema = (dialect: Dialect): readonly string[] => {
  const { key, text: t, doc } = TYPES[dialect];
  return [
    'DROP TABLE IF EXISTS sm_users', 'DROP TABLE IF EXISTS sm_posts',
    // The columns are in another order than declared, so that a value read by its place is seen.
    `CREATE TABLE sm_users (n BIGINT, id ${key}, note ${t}, status ${t}, doc ${doc}, name ${t})`,
    `CREATE TABLE sm_posts (note ${t}, id ${key}, title ${t}, user_id BIGINT)`,
    "INSERT INTO sm_users (id, name, status, n, note, doc) VALUES (1, 'Ada', 'a', 1, 'u1', '{\"a\":1,\"more\":2}'), (2, 'Bob', 'b', 2, 'u2', NULL), (3, 'Cy', NULL, 3, NULL, NULL), (4, 'Dee', 'a', NULL, 'u4', NULL)",
    "INSERT INTO sm_posts (id, user_id, title, note) VALUES (1, 1, 'p1', 'n1'), (2, 1, 'p2', NULL), (3, 2, 'p1', 'n3'), (4, 3, NULL, 'n4')",
    ...(dialect === 'postgres' ? ["SELECT setval('sm_users_id_seq', 4)"] : []),
  ];
};

/** The methods for which no code is to be generated: what they read may be another at each call, or a value of a key may be left out. */
export const notGenerated = (parts: Made['parts']): boolean => ('write' in parts && parts.filter === 'now') || parts.order === 'modelNow' || parts.query === 'now' || parts.cond === 'tupleUndefined';

export function boundSuite(dialect: Dialect, config: DBConfig): void {
 describe(`the methods as they are written and as they are generated, on ${dialect}`, () => {
  const DIR = resolve(__dirname, 'made', dialect);
  let own: Record<string, Method>;
  let methods: Record<string, Method>;
  let state: { names: string[]; titles: string[]; down: boolean; top: bigint };
  const why = new Map<string, string>();

  beforeAll(async () => {
    DBModel.setConfig(config);
    mkdirSync(DIR, { recursive: true });
    writeFileSync(resolve(DIR, 'repo.ts'), text);
    const repo = (await import(resolve(DIR, 'repo.ts'))) as { Matrix: Record<string, Method>; state: typeof state };
    ({ Matrix: methods, state } = repo);
    own = Object.fromEntries(made.flatMap(({ name, twin }) => [name, ...(twin === undefined ? [] : [twin])]).map((n) => [n, methods[n]]));
    const warn = console.warn;
    console.warn = (...line: unknown[]) => {
      const told = /Matrix\.(\w+) is not generated, and runs as it is: (.*)/.exec(line.join(' '));
      if (told !== null) why.set(told[1], told[2]);
      else warn(...line);
    };
    try {
      await generateBehaviors({
        source: resolve(DIR, 'repo.ts'), behavior: 'Matrix', dialect, lang: 'typescript', out: resolve(DIR, 'bound.ts'),
        leafImport: resolve(ROOT, 'src/scp/leaf-transport.js'), runtimeImport: resolve(ROOT, 'src/index.js'),
      });
    } finally {
      console.warn = warn;
    }
    await import(resolve(DIR, 'bound.ts'));
  }, 120_000);
  afterAll(async () => {
    await closeAllPools();
    rmSync(DIR, { recursive: true, force: true });
  });

  const told = (_k: string, x: unknown): unknown => (typeof x === 'bigint' ? `${x}n` : x === undefined ? 'undefined' : x);
  /** All a value holds, the columns that are not declared and the relation too, and its JSON. */
  async function seen(v: unknown, relation?: string): Promise<unknown> {
    if (Array.isArray(v)) return Promise.all(v.map((x) => seen(x, relation)));
    if (v instanceof DBModel) {
      const row = v as unknown as Record<string, unknown>;
      const columns = Object.fromEntries(Object.keys(v).filter((k) => !k.startsWith('_')).sort().map((k) => [k, row[k]]));
      return { model: v.constructor.name, columns, json: JSON.parse(JSON.stringify(v, told)) as unknown, ...(relation === undefined ? {} : { [relation]: await seen(await row[relation]) }) };
    }
    return typeof v === 'object' && v !== null && 'values' in v ? { values: v.values } : v;
  }
  /** What a statement does, and to which tables. */
  const kindOf = (sql: string): string => `${sql.trimStart().split(/\s/)[0].toUpperCase()} ${[...new Set([...sql.matchAll(/\bsm_(?:users|posts)\b/g)].map((m) => m[0]))].sort().join(',')}`;

  interface Outcome { readonly value: unknown; readonly statements: readonly string[]; readonly rows: unknown; readonly sql: readonly string[] }
  async function outcome(method: Method, { parts, relation }: Made, args: readonly unknown[]): Promise<Outcome> {
    const sent: string[] = [];
    const uses = [DBModel.createMiddleware({ execute: async function (next, sql, params) { if (!/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(sql)) sent.push(sql); return next(sql, params); } })];
    if (parts.around === 'find' || parts.around === 'method') {
      uses.push(DBModel.createMiddleware({
        find: async function (_model: unknown, next: Next, conditions: unknown, options: object) { return next(conditions, { ...options, limit: 1 }); },
        update: async function (_model: unknown, next: Next, conditions: unknown, values: unknown, options: unknown) { return next(conditions, values, options); },
      } as never));
    }
    return Middleware.run(async () => {
      for (const s of schema(dialect)) await DBModel.execute(s);
      // What a declaration reads is another value than when the code was generated.
      [state.names, state.titles, state.down, state.top] = [['Ada', 'Dee'], ['p2'], true, 3n];
      const off = uses.map((m) => DBModel.use(m));
      const run = async (): Promise<unknown> => seen(await method(...args), relation);
      let value: unknown;
      try {
        const inside = 'write' in parts ? parts.around !== 'outside' : parts.around === 'transaction';
        value = inside ? await DBModel.transaction(run, { retryOnError: false }) : await run();
      } catch (e) {
        value = { failed: (e as Error).constructor.name, message: (e as Error).message };
      } finally {
        off.forEach((f) => f());
      }
      const rows = [(await DBModel.execute('SELECT * FROM sm_users ORDER BY id')).rows, (await DBModel.execute('SELECT * FROM sm_posts ORDER BY id')).rows];
      return { value, statements: sent.map(kindOf), rows, sql: [...sent] };
    });
  }
  const text1 = (o: unknown): string => JSON.stringify(o, told);

  it('give the same', async () => {
    const wrong: string[] = [];
    const n = { calls: 0, compared: 0, left: 0 };
    for (const m of made) {
      const bound = methods[m.name] !== own[m.name];
      const parts = Object.entries(m.parts).filter(([, v]) => v !== 'none' && v !== 'same').map(([k, v]) => `${k}=${v}`).join(' ');
      for (const args of m.calls) {
        n.calls++;
        const written = await outcome(own[m.name], m, args);
        const differ = (what: string, a: unknown, b: unknown, sql: readonly string[]): void => {
          if (text1(a) !== text1(b)) wrong.push(`${m.name} (${parts}) of ${text1(args)}, ${what}:\n    written   ${text1(a).slice(0, 600)}\n    other     ${text1(b).slice(0, 600)}\n    statements ${written.sql.join(' ; ')} | ${sql.join(' ; ')}`);
        };
        if (bound) {
          n.compared++;
          const generated = await outcome(methods[m.name], m, args);
          for (const what of ['value', 'statements', 'rows'] as const) differ(what, written[what], generated[what], generated.sql);
        }
        if (m.twin !== undefined && args[0] === undefined) {
          n.left++;
          const without = await outcome(own[m.twin], m, args.slice(1));
          differ('left out', [written.value, written.rows], [without.value, without.rows], without.sql);
        }
      }
    }
    const apart = made.filter((m) => methods[m.name] === own[m.name]);
    const reasons = new Map<string, number>();
    for (const { name, parts } of made) {
      const isApart = methods[name] === own[name];
      if (isApart !== notGenerated(parts)) wrong.push(`${name}: ${isApart ? `is not generated: ${why.get(name)}` : 'is generated, and was not to be'}`);
      if (isApart && !why.has(name)) wrong.push(`${name}: is not generated, and no reason was given`);
    }
    for (const { name } of apart) {
      const reason = (why.get(name) ?? 'no reason was given').replace(/^\S+:\d+:\d+ Matrix\.\w+/, '').replace(/'?\b[UPWV]\d+\w*(\.\w+)*'?/g, '…').slice(0, 110);
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
    console.log([
      `${dialect}: ${made.length} methods: ${made.length - apart.length} compared in ${n.compared} of ${n.calls} calls; ${n.left} calls held against the method without the condition`,
      `${apart.length} methods are no comparison, as no code is generated for them:`, ...[...reasons].sort((a, b) => b[1] - a[1]).map(([r, c]) => `  ${c} ${r}`),
    ].join('\n'));
    expect(wrong.join('\n')).toBe('');
  }, 60_000);
 });
}
