/** The generated side: each operation is the generated function, called as an application calls it. */

// @implements BENCH-2
import 'reflect-metadata';
import { DBModel, Middleware } from '../../../dist/index.cjs';
import { leafHandlersAsync } from '../../../dist/scp/index.mjs';
import type { ReadRows, ResultFields } from '../../../src/scp/leaves.js';
import { Bench } from '../../crosslang/behaviors.js';
import { bindAsync } from './flat/behaviors.js';
import { input, MYSQL, rowsOf, write } from './replay.js';

// @implements BENCH-2
await (MYSQL ? import('../../crosslang/ts-cell/bench_mysql.js') : import('../../crosslang/ts-cell/bench_postgres.js'));

// @implements BENCH-2
const { email } = (MYSQL ? {} : input('findUnique')) as { email: string };
// @implements BENCH-2
const created = (MYSQL ? input('nestedCreate') : input('create')) as { email: string; name: string; title: string };
// @implements BENCH-2
const { rows } = (MYSQL ? {} : input('createMany')) as { rows: { email: string; name: string }[] };

// The statement leaves answer from memory; the others are the library's.
// @implements BENCH-2
async function query(sql: string, params: unknown[], _call: string, _lead: string, _at: bigint, _paramsAt: bigint, _opts: unknown, fields: ResultFields, make: ReadRows<unknown>): Promise<unknown[]> {
  return make(rowsOf(sql, params), fields.columns.map(([name]) => name));
}
// @implements BENCH-2
const run = bindAsync({ ...leafHandlersAsync({ execAsync: null as never, dialect: 'postgres' }), query, writable: () => 0n, writeSQL: write } as never);

// @implements BENCH-2
export const layer1: Record<string, () => Promise<unknown>> = {
  findUnique: () => run.findUnique({ email }),
  findAll: () => run.findAll(),
  create: () => run.create(created),
  createMany: () => run.createMany({ rows }),
};

// @implements BENCH-2
DBModel.setConfig({ driver: MYSQL ? 'mysql' : 'postgres', database: 'replay' });

// @implements BENCH-2
export const layer2: Record<string, () => Promise<unknown>> = {
  findUnique: () => Middleware.run(() => Bench.findUnique(email)),
  findAll: () => Middleware.run(() => Bench.findAll()),
  nestedRelations: () => Middleware.run(() => Bench.nestedRelations(100)),
  compositeRelations: () => Middleware.run(() => Bench.compositeRelations(100)),
  create: () => Middleware.run(() => DBModel.transaction(() => Bench.create(created.email, created.name))),
  createMany: () => Middleware.run(() => DBModel.transaction(() => Bench.createMany(rows))),
  nestedCreate: () => Middleware.run(() => DBModel.transaction(() => Bench.nestedCreate(created.email, created.name, created.title))),
};

/** What an operation gave, as plain values: the row of a layer 1 result, the columns and relations of a model. */
// @implements BENCH-2
export async function plain(value: unknown): Promise<unknown> {
  if (Array.isArray(value)) return Promise.all(value.map(plain));
  if (value instanceof DBModel) {
    const model = value as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [name, v] of Object.entries(model)) if (!name.startsWith('_')) out[name] = v;
    for (const name of ['posts', 'comments']) if (name in model && model._relationCache != null) out[name] = await plain(await model[name]);
    return out;
  }
  // The key of a write is a column to the application, and its name in a statement.
  if (value != null && typeof value === 'object' && 'key' in value) return { ...value, key: (value.key as unknown[]).map(String) };
  return value != null && typeof value === 'object' && 'v' in value ? value.v : value;
}
