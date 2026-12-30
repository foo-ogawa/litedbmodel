// The two modes of the TypeScript cell that run litedbmodel. Both call the methods of `behaviors.ts`, as an application
// does: `runtime` runs them as they are written, over DBModel, which builds each statement when it is called; `codegen`
// first imports the file generated of them (`gen-native.ts`), which puts the generated code in their place.

// @implements BENCH-1
import 'reflect-metadata';
import { closeAllPools, DBModel, Middleware } from '../../../dist/index.cjs';

import { callBench } from '../call.js';
import type { Cell, Dialect } from './cell.js';
import { digest, MYSQL_CONFIG, PG_CONFIG, setupFor, SQLITE_CONFIG } from './cell.js';

/** A result with the relations read into it in place of the promises that give them. */
// @implements BENCH-1
async function plain(result: unknown): Promise<unknown> {
  if (Array.isArray(result)) return Promise.all(result.map(plain));
  if (!(result instanceof DBModel)) return result;
  const row = result as unknown as Record<string, unknown>;
  const own: Record<string, unknown> = { ...row };
  for (const relation of ['posts', 'comments']) if (relation in row && loaded(result, relation)) own[relation] = await plain(await row[relation]);
  return own;
}

/** The rows a result was made of: its models, those of its relations, or the keys of a write. */
// @implements BENCH-1
async function rowsOf(result: unknown): Promise<number> {
  if (Array.isArray(result)) return (await Promise.all(result.map(rowsOf))).reduce((n, m) => n + m, 0);
  if (result instanceof DBModel) {
    const row = result as unknown as Record<string, unknown>;
    let n = 1;
    for (const relation of ['posts', 'comments']) if (relation in row && loaded(result, relation)) n += await rowsOf(await row[relation]);
    return n;
  }
  return Array.isArray((result as { values?: unknown } | null | undefined)?.values) ? (result as { values: unknown[] }).values.length : 0;
}

// @implements BENCH-1
const loaded = (model: DBModel, relation: string): boolean =>
  (model as unknown as { _relationCache: Map<string, unknown> | null })._relationCache?.has(`hasMany:${relation}`) === true;

/** Held so the engine cannot leave out the making of the result. */
// @implements BENCH-1
let sink: unknown;

// @implements BENCH-1
export async function openLibrary(dialect: Dialect, generated: boolean): Promise<Cell> {
  const setup = setupFor(dialect);
  if (generated) await import(`./bench_${dialect}.js`);

  // Statements are counted in the untimed run of an operation only, from the log of the driver: with a middleware registered
  // they all go there.
  let counting = false;
  let count = 0;
  let rows = 0;
  let returned = '';
  const none = DBModel.createMiddleware({});
  const mysqlConfig = { ...MYSQL_CONFIG, mysql2: { allowPublicKeyRetrieval: MYSQL_CONFIG.allowPublicKeyRetrieval } };
  const config = dialect === 'sqlite' ? SQLITE_CONFIG : dialect === 'postgres' ? PG_CONFIG : mysqlConfig;
  const off = (): void => {};
  DBModel.setConfig(
    { ...config, max: 4 },
    { logger: { debug: (message: string) => { if (counting && message.startsWith('SQL: ')) count++; }, info: off, warn: off, error: off } },
  );
  const raw = (statements: readonly string[]): Promise<void> =>
    Middleware.run(async () => { for (const sql of statements) await DBModel.execute(sql); });
  await raw(setup.schema);

  return {
    dialect,
    sync: false,
    seed: () => raw([...setup.delete, ...setup.insert]),
    // Each call is one request: its statements run in one request scope.
    run: async (op, input) => {
      if (!counting) {
        sink = await Middleware.run(() => callBench(op, input));
        return;
      }
      const stop = DBModel.use(none);
      try {
        await Middleware.run(async () => {
          const result = await callBench(op, input);
          const own = count;
          rows = await rowsOf(result);
          returned = digest(await plain(result));
          if (count !== own) throw new Error(`${op}: reading its result ran a statement`);
          sink = result;
        });
      } finally {
        stop();
        counting = false;
      }
    },
    close: () => closeAllPools(),
    statements: () => count,
    rows: () => rows,
    returned: () => returned,
    written: () => Middleware.run(async () => (await DBModel.execute(setup.written)).rows.map((row) => row.line as string)),
    resetCounters: () => {
      counting = true;
      count = 0;
      rows = 0;
    },
  };
}
