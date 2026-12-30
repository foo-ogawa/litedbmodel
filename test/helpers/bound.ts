/**
 * The methods of a class called as the application wrote them, and with the code generated of them in their place
 * (`bindBehaviors`), over the same tables.
 */

import { mkdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { closeAllPools, DBModel, generateBehaviors, Middleware, type DBConfig } from '../../src';
import { mysqlConfig, pgConfig } from './setup';

const ROOT = resolve(__dirname, '../..');
export type Dialect = 'postgres' | 'mysql' | 'sqlite';
export const DIALECTS: readonly Dialect[] = ['sqlite', 'postgres', 'mysql'];
export const CONFIG: Record<Dialect, DBConfig> = { postgres: pgConfig, mysql: mysqlConfig, sqlite: { driver: 'sqlite', database: ':memory:' } };

/** Each run has generated code of its own: a class is bound when it is first imported. */
let runs = 0;

export type Method = (...args: unknown[]) => Promise<unknown>;

/**
 * Whether a statement reads or writes, and the table it does it to. The text of a generated statement differs from the one
 * `DBModel` sends (it names the columns, and takes a list as one parameter), so the statements are compared by these.
 */
export function statementShape(sql: string): string {
  const [, verb, written] = /^\s*(INSERT(?: OR IGNORE| IGNORE)? INTO|UPDATE|DELETE FROM)\s+([\w."`]+)/i.exec(sql) ?? [];
  if (verb !== undefined) return `${verb.split(' ')[0].toUpperCase()} ${written}`;
  // A list of keys is read beside the table, from a function (`unnest(…)`, `JSON_TABLE(…)`) that is no table of the read.
  return `SELECT ${/\b(?:FROM|JOIN|STRAIGHT_JOIN)\s+([\w."`]+)(?![\w."`]|\s*\()/i.exec(sql)?.[1] ?? sql}`;
}

/** What is seen of a value: the class and the columns of a model, and the relations read with it. */
async function seen(value: unknown, relations: readonly string[]): Promise<unknown> {
  if (Array.isArray(value)) return Promise.all(value.map((v) => seen(v, relations)));
  if (value instanceof DBModel) {
    const row = value as unknown as Record<string, unknown>;
    const loaded = await Promise.all(relations.filter((r) => r in value).map(async (r) => [r, await seen(await row[r], relations)]));
    return { model: value.constructor.name, ...Object.fromEntries(Object.keys(value).filter((k) => !k.startsWith('_')).map((k) => [k, row[k]])), ...Object.fromEntries(loaded) };
  }
  if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([k, v]) => [k, await seen(v, relations)])));
  }
  return value;
}

const shown = (args: readonly unknown[]): string =>
  args.map((a) => (typeof a === 'bigint' ? `${a}n` : JSON.stringify(a, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v)))).join(', ');

export interface Bound {
  /** The file of the class, from the root of the repository. */
  readonly source: string;
  readonly behavior: string;
  readonly target: object;
  /** The tables the methods use, which are made before every call. */
  readonly tables: readonly string[];
  readonly schema: (dialect: Dialect) => readonly string[];
  /** A call of every method, of every kind of argument it takes. */
  readonly calls: Readonly<Record<string, readonly unknown[][]>>;
  /** The relations a method reads with its rows. */
  readonly loaded?: Readonly<Record<string, readonly string[]>>;
  /** The methods whose statements this database does not have: both ways fail alike. */
  readonly fails?: readonly string[];
  /** The methods are called outside a transaction. */
  readonly outside?: true;
  /** The methods whose generated keys the two ways may number with other gaps: each key of the first table is compared by its place. */
  readonly gapped?: readonly string[];
  /** What of a row of a table is compared. */
  readonly row?: (row: Record<string, unknown>) => Record<string, unknown>;
}

export interface BoundMethods {
  /** The methods, with the generated code in their place. */
  readonly methods: Record<string, Method>;
  /** As the application wrote them. */
  readonly own: Readonly<Record<string, Method>>;
  /** Make the tables again, in a request scope. */
  seed(): Promise<void>;
}

/**
 * Run every call both ways on `dialect`: it gives the same value or failure, leaves the same rows, and sends as many
 * statements, each reading or writing the same table, in the same order.
 */
export function boundAndDirect(spec: Bound, dialect: Dialect): BoundMethods {
  const methods = spec.target as Record<string, Method>;
  const own = Object.fromEntries(Object.keys(spec.calls).map((name) => [name, methods[name]]));
  let statements: string[] = [];
  // Sees the statements of a call while it is in use; without it they are not compared.
  const Seen = DBModel.createMiddleware({
    execute: async function (next, sql, params) {
      statements.push(statementShape(sql));
      return next(sql, params);
    },
  });
  const seed = async (): Promise<void> => {
    for (const s of spec.schema(dialect)) await DBModel.execute(s);
  };

  beforeAll(async () => {
    DBModel.setConfig(CONFIG[dialect]);
    const out = resolve(ROOT, 'conformance/.generated', `${basename(spec.source, '.ts')}-${spec.behavior}-${dialect}-${++runs}`, 'bound.ts');
    mkdirSync(dirname(out), { recursive: true });
    await generateBehaviors({
      source: resolve(ROOT, spec.source), behavior: spec.behavior, dialect, lang: 'typescript', out,
      leafImport: resolve(ROOT, 'src/scp/leaf-transport.js'), runtimeImport: resolve(ROOT, 'src/index.js'),
    });
    await import(out);
  }, 120_000);
  afterAll(async () => {
    await Middleware.run(async () => {
      for (const t of spec.tables) await DBModel.execute(`DROP TABLE IF EXISTS ${t}`);
    });
    await closeAllPools();
    Object.assign(methods, own);
  });

  /** The call, over the tables made again: what it gives (or fails with), the tables after it, and its statements. */
  async function outcome(method: Method, name: string, args: readonly unknown[]): Promise<unknown> {
    return Middleware.run(async () => {
      await seed();
      let sent: string[] = [];
      const value = await (spec.outside === true ? (run: () => Promise<unknown>) => run() : (run: () => Promise<unknown>) => DBModel.transaction(run))(async () => {
        statements = [];
        const given = await method(...args);
        sent = [...statements];
        const all = await seen(given, spec.loaded?.[name] ?? []);
        expect(statements, 'reading the loaded relations runs no statement').toHaveLength(sent.length);
        return all;
      }).catch((e: unknown) => ({ failed: (e as Error).constructor.name, message: (e as Error).message }));
      const tables: Record<string, unknown> = {};
      for (const t of spec.tables) tables[t] = (await DBModel.execute(`SELECT * FROM ${t} ORDER BY 1, 2`)).rows.map(spec.row ?? ((row) => row));
      return { value, tables, statements: sent };
    });
  }

  /** `outcome` with each key of the first table, in its rows and in the keys given, as its place among them. */
  const byPlace = (outcome: { tables: Record<string, unknown> }): unknown => {
    const ids = (outcome.tables[spec.tables[0]] as Record<string, unknown>[]).map((row) => row.id);
    const placed = (v: unknown, key: boolean): unknown => {
      if (Array.isArray(v)) return v.map((x) => placed(x, key));
      if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, placed(x, k === 'id' || k === 'values')]));
      return key && ids.includes(v) ? `row ${ids.indexOf(v)}` : v;
    };
    return placed(outcome, false);
  };

  for (const [name, calls] of Object.entries(spec.calls)) {
    it(name, async () => {
      expect(methods[name], 'the generated code is in its place').not.toBe(own[name]);
      const both = async (): Promise<void> => {
        for (const args of calls) {
          const direct = await outcome(own[name], name, args);
          const failed = typeof (direct as { value: { failed?: unknown } | null }).value === 'object' && (direct as { value: { failed?: unknown } | null }).value?.failed !== undefined;
          expect(failed, `${name}(${shown(args)}) as written fails: ${shown([direct])}`).toBe(spec.fails?.includes(name) ?? false);
          const compared = spec.gapped?.includes(name) === true ? byPlace : (o: unknown) => o;
          expect(compared((await outcome(methods[name], name, args)) as never), `${name}(${shown(args)})`).toStrictEqual(compared(direct as never));
        }
      };
      const off = DBModel.use(Seen);
      try {
        await both();
      } finally {
        off();
      }
      await both(); // Without a middleware the statements take the pool of the connection itself.
    });
  }

  return { methods, own, seed };
}
