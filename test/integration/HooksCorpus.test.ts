/**
 * What the hooks of a middleware do, written once for the five languages (`conformance/vectors-livedb/hooks.json`): here on the
 * methods of `conformance/declarations.ts` as TypeScript runs them while a middleware is registered. SQLite, PostgreSQL, MySQL.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeAllPools, createMiddleware, DBModel, Middleware, sql, type Conds, type DBConfig } from '../../src';
import { getColumnMeta } from '../../src/decorators';
import { Conformance } from '../../conformance/declarations';
import { SCHEMA } from '../../conformance/harness';
import { mysqlConfig, pgConfig, skipIntegrationTests } from '../helpers/setup';

interface Relations { readonly [name: string]: Relations }
interface Hook {
  readonly on: string;
  readonly at?: string;
  readonly model?: string;
  readonly where?: readonly [string, ...unknown[]];
  readonly set?: readonly [string, unknown];
  readonly text?: readonly [string, string];
  readonly stop?: true;
  readonly fail?: string;
  readonly first?: false;
}
interface Scenario {
  readonly name: string;
  readonly only?: 'generated';
  readonly entry: string;
  readonly input: Record<string, unknown>;
  readonly relations?: Relations;
  readonly hook: Hook;
  readonly second?: Hook;
  readonly off?: 'first' | 'all';
  readonly elsewhere?: true;
  readonly ids?: unknown;
  readonly count?: number;
  readonly fails?: string;
  readonly table?: string;
  readonly columns?: string;
  readonly rows?: readonly (readonly unknown[])[];
  readonly sent: readonly string[];
}
const read = (file: string): never => JSON.parse(readFileSync(join(__dirname, '../../conformance/vectors-livedb', file), 'utf8')) as never;
const { scenarios, statements }: { scenarios: Scenario[]; statements: { calls: string[]; raw: [string, number] } } = read('hooks.json');
const corpus: { vectors: { name: string; entry: string; input: Record<string, unknown>; expectedStatements: { sql: string; params: unknown[] }[] }[] } = read('livedb.json');

const DATABASES: readonly (readonly [string, DBConfig])[] = [
  ['sqlite', { driver: 'sqlite', database: ':memory:' }],
  ...(skipIntegrationTests ? [] : [['postgres', pgConfig], ['mysql', mysqlConfig]] as const),
];

type Next = (...args: unknown[]) => Promise<unknown>;

/** A condition with its values, as TypeScript writes it: sql`a = ${1} OR a = ${2}`. */
function conditionOf([text, ...values]: readonly [string, ...unknown[]]): unknown {
  const parts = text.split('?');
  return sql(Object.assign([...parts], { raw: parts }), ...(values as never[]));
}

/** The middleware of a scenario, as TypeScript writes it. */
function middlewareOf(hook: Hook): ReturnType<typeof createMiddleware> {
  const act = async (next: () => Promise<unknown>, none: unknown): Promise<unknown> => {
    if (hook.fail !== undefined) throw new Error(hook.fail);
    return hook.stop ? none : next();
  };
  if (hook.on === 'execute') {
    return createMiddleware({
      execute: async (next, sql, params) => {
        if (!sql.startsWith(hook.at!)) return next(sql, params);
        const result = (await act(() => next(sql, params), { rows: [], rowCount: 0 })) as Awaited<ReturnType<typeof next>>;
        return hook.first === false ? { ...result, rows: result.rows.slice(1) } : result;
      },
    });
  }
  if (hook.on === 'query') return createMiddleware({ query: (_model, next, sql, params) => next(sql.replace(...hook.text!), params) });
  const columnOf = (model: object): never => [...getColumnMeta(model)!.keys()].filter((k) => k === hook.set![0]).map((k) => (model as Record<string, unknown>)[k])[0] as never;
  const withValue = (model: object, pairs: readonly (readonly [unknown, unknown])[]): unknown => pairs.map(([c, v]) => (String(c) === String(columnOf(model)) ? [c, hook.set![1]] : [c, v]));
  const each = async (model: { name: string }, next: Next, ...args: unknown[]): Promise<unknown> => {
    if (hook.model !== undefined && model.name !== `${hook.model}Model`) return next(...args);
    if (hook.where !== undefined) args[0] = [conditionOf(hook.where), ...(args[0] as readonly unknown[])] as unknown as Conds;
    if (hook.set !== undefined) {
      const at = hook.on === 'update' ? 1 : 0;
      args[at] = hook.on.endsWith('Many') ? (args[at] as never[]).map((r) => withValue(model, r)) : withValue(model, args[at] as never);
    }
    const result = await act(() => next(...args), hook.on === 'find' ? [] : null);
    return hook.first === false ? (result as unknown[]).slice(1) : result;
  };
  return createMiddleware({ [hook.on]: each } as never);
}

/** The id of each row, with those of the rows of its relations. */
async function idsOf(v: unknown, relations: Relations = {}): Promise<unknown> {
  if (Array.isArray(v)) return Promise.all(v.map((row) => idsOf(row, relations)));
  const row = v as Record<string, unknown>;
  const names = Object.keys(relations);
  return names.length === 0 ? Number(row.id) : [Number(row.id), ...(await Promise.all(names.map(async (name) => idsOf(await row[name], relations[name]))))];
}

const bigints = (v: unknown): unknown => (typeof v === 'number' ? BigInt(v) : Array.isArray(v) ? v.map(bigints) : typeof v === 'object' && v !== null ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, bigints(x)])) : v);
const call = (entry: string, input: Record<string, unknown>): Promise<unknown> => (Conformance as unknown as Record<string, Next>)[entry](...Object.values(input).map(bigints));
const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? { $bigint: String(x) } : x)));

describe.each(DATABASES)('the hooks of a middleware on %s', (dialect, config) => {
  const sent: { sql: string; params: unknown[] }[] = [];
  const recorder = createMiddleware({ execute: (next, sql, params) => (sent.push({ sql, params: params ?? [] }), next(sql, params)) });

  beforeAll(() => DBModel.setConfig(config));
  beforeEach(async () => {
    await Middleware.run(async () => {
      for (const statement of SCHEMA) await DBModel.execute(statement);
    });
    sent.length = 0;
  });
  afterEach(() => DBModel.clearMiddlewares());
  afterAll(() => closeAllPools());

  // @verifies(ts) MW-1, FR-034-01, FR-034-03, FR-034-04, FR-034-05, FR-034-06, FR-034-07, FR-034-08
  it.each(scenarios.filter((s) => s.only === undefined).map((s) => [s.name, s] as const))('%s', async (_name, s) => {
    if (s.elsewhere) await Middleware.run(async () => void DBModel.use(middlewareOf(s.hook)), { inherit: false });
    else {
      const off = DBModel.use(middlewareOf(s.hook));
      if (s.second !== undefined) DBModel.use(middlewareOf(s.second));
      if (s.off === 'first') off();
      if (s.off === 'all') DBModel.clearMiddlewares();
    }
    DBModel.use(recorder);
    const got = await Middleware.run(() => (s.table === undefined ? call(s.entry, s.input) : DBModel.transaction(() => call(s.entry, s.input)))
      .then(async (v) => (s.count !== undefined ? Number(v) : s.ids === undefined ? undefined : idsOf(v, s.relations)), (e: Error) => ({ fails: e.message })));
    expect(got).toEqual(s.fails !== undefined ? { fails: expect.stringContaining(s.fails) as unknown } : s.count ?? s.ids);
    expect(sent.map(({ sql }) => sql.split(' ', 1)[0].replace('WITH', 'SELECT')).filter((word) => !['BEGIN', 'COMMIT', 'ROLLBACK'].includes(word))).toEqual(s.sent);
    DBModel.clearMiddlewares();
    if (s.table === undefined) return;
    const { rows } = await Middleware.run(() => DBModel.execute(`SELECT ${s.columns} FROM ${s.table} ORDER BY id`));
    expect(rows.map((r) => Object.values(r).map((v, i) => (i === 0 ? Number(v) : v)))).toEqual(s.rows);
  });

  // @verifies(ts) MW-1-1, FR-034-02
  it('a hook of the statements sees each one of a transaction, with its parameters', async () => {
    DBModel.use(recorder);
    const vectors = statements.calls.map((name) => corpus.vectors.find((v) => v.name === `${name} [${dialect}]`)!);
    await Middleware.run(() => DBModel.transaction(async () => {
      for (const v of vectors) await call(v.entry, v.input);
      await DBModel.execute(statements.raw[0], [statements.raw[1]]);
    }));
    // TypeScript writes its statements otherwise than the generated code (`SELECT *`): what each does, and to which table.
    // On MySQL each value of a list or of a batch is a parameter here, and the generated code has one for all. On SQLite a row of a
    // batch is the list of its values here, and a record of them there.
    const apart = (params: readonly unknown[]): unknown[] => params.flatMap((p) => {
      if (dialect === 'postgres' || typeof p !== 'string' || !p.startsWith('[')) return [p];
      const values = (JSON.parse(p) as unknown[]).map((v) => (typeof v === 'object' ? Object.values(v!) : v));
      return dialect === 'sqlite' ? [values] : (bigints(values) as unknown[]).flat();
    });
    const what = (all: readonly { sql: string; params: unknown[] }[]): unknown => all.map(({ sql, params }) => [sql.split(' ', 1)[0], /(?:FROM|INTO|JOIN) (conf_\w+)/.exec(sql)?.[1], apart(params)]);
    expect(plain(what(sent))).toEqual(plain(what([{ sql: 'BEGIN', params: [] }, ...vectors.flatMap((v) => v.expectedStatements), { sql: statements.raw[0], params: [statements.raw[1]] }, { sql: 'COMMIT', params: [] }])));
  });
});
