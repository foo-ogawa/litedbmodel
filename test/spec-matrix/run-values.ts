/**
 * Runs a pair of `values.ts` on the database that is configured: with a middleware of `execute`, which counts the statements, and
 * with none, as a statement takes another way there.
 */
import { DBModel, Middleware } from '../../src';
import { KINDS, PLACES, USERS, type Kind, type PlaceName, type Shape } from './values';

export type Dialect = 'sqlite' | 'postgres' | 'mysql';
const TYPES: Record<Dialect, { key: string; real: string; time: string; text: string; bytes: string; json: string }> = {
  sqlite: { key: 'INTEGER PRIMARY KEY', real: 'REAL', time: 'TEXT', text: 'TEXT', bytes: 'BLOB', json: 'TEXT' },
  postgres: { key: 'BIGINT PRIMARY KEY', real: 'DOUBLE PRECISION', time: 'TIMESTAMP', text: 'TEXT', bytes: 'BYTEA', json: 'JSONB' },
  mysql: { key: 'BIGINT PRIMARY KEY', real: 'DOUBLE', time: 'DATETIME', text: 'VARCHAR(50)', bytes: 'VARBINARY(99)', json: 'JSON' },
};
const lit = (v: unknown): string => (v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v)}'`);
export async function seed(dialect: Dialect): Promise<void> {
  const t = TYPES[dialect];
  for (const s of [
    'DROP TABLE IF EXISTS sm_users', 'DROP TABLE IF EXISTS sm_posts',
    `CREATE TABLE sm_users (id ${t.key}, name ${t.text} DEFAULT 'dflt', status ${t.text}, n BIGINT, f ${t.real}, at ${t.time} NULL, raw ${t.bytes}, doc ${t.json})`,
    `CREATE TABLE sm_posts (id ${t.key}, user_id BIGINT, title ${t.text})`,
    `INSERT INTO sm_users (id, name, status, n, f, at) VALUES ${USERS.map((u) => `(${[u.id, u.name, u.status, u.n, u.f, u.at].map(lit).join(', ')})`).join(', ')}`,
    "INSERT INTO sm_posts (id, user_id, title) VALUES (1, 1, 'a'), (2, 1, 'b'), (3, 2, 'b')",
  ]) await DBModel.execute(s);
}

/** A value as it is told: a bigint and a number that is no text of JSON are told apart from texts. */
export const told = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? Number(x) : typeof x === 'number' && !Number.isFinite(x) ? String(x) : x === undefined ? 'undefined' : x));

/** Bytes in one form, whether the database gives them as bytes or, as SQLite does of a text, as a text. */
const hex = (v: unknown): unknown => (v instanceof Uint8Array || typeof v === 'string' ? `x${Buffer.from(v as string).toString('hex')}` : v);
/** A document as it is read, whether the driver gives it or its text. */
function document(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return v; }
}
/** Every row of the table by its id, with all of its columns. */
async function rows(): Promise<ReadonlyMap<number, Record<string, unknown> & { readonly id: number }>> {
  const { rows: read } = await DBModel.execute('SELECT * FROM sm_users ORDER BY id');
  return new Map((read as Record<string, unknown>[]).map((r) => [Number(r.id), { ...r, id: Number(r.id), raw: hex(r.raw), doc: document(r.doc) }]));
}

export interface Outcome {
  /** `refused`: it failed and nothing was sent. `failed`: it failed after a statement was sent, or without a middleware to tell. */
  readonly how: 'seen' | 'refused' | 'failed';
  readonly seen: string;
}
/** The row a batch writes beside the one that is looked at, and what is written in it (a time is read as a `Date` or as a text without its zone); `beside` of `values.ts` gives a list only beside a list. */
function second(place: PlaceName): { readonly id: number; readonly sees: Exclude<Shape, 'ids'>; readonly is: (cell: unknown) => boolean } | undefined {
  if (place === 'createMany key') return { id: 8, sees: 'name', is: (v) => v === 'y' };
  const id = place.startsWith('createMany') ? 8 : place.startsWith('updateMany') && place !== 'updateMany key' ? 2 : 0;
  if (id === 0) return undefined;
  const { sees } = PLACES[place];
  return { id, sees: sees as 'name', is: (v) => (sees === 'name' ? v === 'x' : sees === 'raw' ? v === 'x78' : sees === 'doc' ? told(v) === '{"x":7}' : sees === 'at' ? [String(v), `${String(v)}Z`, v as Date].some((t) => new Date(t).getTime() === KINDS.date.getTime()) : Number(v) === 7) };
}
/** What the text of an outcome has when rows the call does not name were made or changed. */
export const OTHERS = ', and other rows: ';
export type Way = 'with a middleware' | 'without';
export const WAYS: readonly Way[] = ['with a middleware', 'without'];
export async function outcome(dialect: Dialect, place: PlaceName, kind: Kind, way: Way): Promise<Outcome> {
  const { sees, call, id } = PLACES[place];
  let sent = 0;
  const count = DBModel.createMiddleware({ execute: async function (next, sql, params) { if (!/^\s*(BEGIN|START|COMMIT|ROLLBACK)/i.test(sql)) sent++; return next(sql, params); } });
  return Middleware.run(async () => {
    await seed(dialect);
    const before = await rows();
    const off = way === 'without' ? (): void => {} : DBModel.use(count);
    try {
      let given: unknown;
      await DBModel.transaction(async () => { given = await call(KINDS[kind] as never); }, { retryOnError: false });
      if (sees === 'ids') return { how: 'seen', seen: told((given as { id: bigint }[]).map((r) => Number(r.id)).sort((a, b) => a - b)) };
      off();
      const after = await rows();
      const row = after.get(Number(id));
      const beside = second(place);
      // No row but the ones the call names is made or changed: of these the ids and names.
      const touched = [...after.values()].filter((o) => o.id !== Number(id) && o.id !== beside?.id && told(before.get(o.id)) !== told(o));
      // SQLite numbers a row whose key has no value, and MySQL rounds a key: the one row made is the one looked at. `createMany key` takes two rows away first.
      if (row === undefined && touched.length === 1 && (place === 'createMany key' ? USERS.slice(2) : USERS).every((u) => u.id !== touched[0].id)) return { how: 'seen', seen: 'a row with a number of the database' };
      if (beside !== undefined && !Array.isArray(KINDS[kind]) && !beside.is(after.get(beside.id)?.[beside.sees])) touched.push(after.get(beside.id) ?? { id: beside.id, name: 'no row' });
      return { how: 'seen', seen: `${row === undefined ? 'no row' : told(row[sees])}${touched.length === 0 ? '' : `${OTHERS}${touched.map((o) => `${o.id}=${told(o.name)}`).join(' ')}`}` };
    } catch (e) {
      return { how: way !== 'without' && sent === 0 ? 'refused' : 'failed', seen: `${(e as Error).constructor.name}: ${(e as Error).message}`.split('\n')[0].slice(0, 160) };
    } finally {
      off();
    }
  });
}
