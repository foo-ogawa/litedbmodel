/**
 * A write of generated code runs inside a transaction open on the context it runs on, and nowhere else: SQLite in
 * process, PostgreSQL and MySQL on the test servers.
 */
import 'reflect-metadata';
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import mysql from 'mysql2/promise';
import pg from 'pg';
import {
  AsyncSqlRuntime, ConnectionRegistry, LimitExceededError, configurePgDeboxTypeParsers, PooledAsyncContext, SqlRuntime, WriteInReadOnlyContextError, WriteOutsideTransactionError,
  WriterStickyClock, contextForDriver, createMiddleware, leafHandlers, leafHandlersAsync, mysqlConnectionPool, mysqlDeboxPoolOptions, pgConnectionPool,
  runGuarded, runGuardedAsync, sqlFailureOf, transaction, use, withReadOnly, withWriter, type AsyncConnectionPool,
} from '../../src/scp';
import { DBModel, TransactionClosedError, closeAllPools, column, model } from '../../src';
import { Middleware } from '../../src/Middleware';
import { mysqlConfig, pgConfig, sqliteConfig } from '../helpers/setup';
import { postgresPlaces, type Places } from '../helpers/places';

/** Unique per run: other sessions share the databases. */
const T = `ts_write_${process.pid}`;

type Runtime = SqlRuntime | AsyncSqlRuntime;
interface Engine {
  readonly name: 'sqlite' | 'postgres' | 'mysql';
  /** Two runtimes on two contexts. */
  readonly rt: Runtime;
  readonly other: Runtime;
  tx<R>(body: () => R | Promise<R>, on?: Runtime): Promise<R>;
  /** The rows as another connection sees them: `id=v`. */
  stored(): Promise<string[]>;
  /** How many connections were taken since the last call. */
  taken(): number;
  guarded(sql: string): unknown;
  leaf(sql: string, params: readonly unknown[], returning: boolean): unknown;
  /** Run SQL on a connection of the test's own. */
  own(sql: string): Promise<unknown>;
}

const engines: Engine[] = [];
const closers: (() => unknown)[] = [];
const format = (rows: readonly { id: unknown; v: unknown }[]): string[] => rows.map((r) => `${r.id}=${r.v}`);
const SELECT = `SELECT id, v FROM ${T} ORDER BY id`;

/** `pool`, counting what is taken from it. */
function counting(pool: AsyncConnectionPool, count: () => void): AsyncConnectionPool {
  return { acquire: () => (count(), pool.acquire()), release: (conn, destroy) => pool.release(conn, destroy) };
}

function asyncEngine(name: 'postgres' | 'mysql', pool: AsyncConnectionPool, own: (sql: string) => Promise<unknown>, rows: () => Promise<{ id: unknown; v: unknown }[]>): Engine {
  let count = 0;
  const [ctx, otherCtx] = [0, 1].map(() => new PooledAsyncContext(counting(pool, () => void count++)));
  const [rt, other] = [ctx, otherCtx].map((execAsync) => new AsyncSqlRuntime({ execAsync, dialect: name }));
  const leaves = leafHandlersAsync({ execAsync: ctx, dialect: name });
  return {
    name, rt, other, own,
    tx: (body, on = rt) => transaction(on === rt ? ctx : otherCtx, async () => body(), { retryOnError: false }, name),
    stored: async () => format(await rows()),
    taken: () => { const n = count; count = 0; return n; },
    guarded: (sql) => runGuardedAsync(ctx, sql, [], 'INSERT'),
    leaf: (sql, params, returning) => leaves.executeSQL({ sql, params, opts: { db: null, write: { returning }, whereDynamic: null, guard: null } } as never, {} as never),
  };
}

beforeAll(async () => {
  const [db, otherDb] = [new Database(':memory:'), new Database(':memory:')];
  const exec = contextForDriver(db);
  const rt = new SqlRuntime({ exec, dialect: 'sqlite' });
  const other = new SqlRuntime({ exec: contextForDriver(otherDb), dialect: 'sqlite' });
  for (const d of [db, otherDb]) d.exec(`CREATE TABLE ${T} (id INT PRIMARY KEY, v INT NOT NULL)`);
  const leaves = leafHandlers({ exec, dialect: 'sqlite' });
  engines.push({
    name: 'sqlite', rt, other,
    async tx(body, on = rt) {
      const at = on === rt ? db : otherDb;
      at.exec('BEGIN');
      try {
        const result = await body();
        at.exec('COMMIT');
        return result;
      } catch (e) {
        at.exec('ROLLBACK');
        throw e;
      }
    },
    stored: async () => format([...db.prepare(SELECT).all(), ...otherDb.prepare(SELECT).all()] as { id: unknown; v: unknown }[]),
    taken: () => 0,
    guarded: (sql) => runGuarded(exec, sql, [], 'INSERT'),
    leaf: (sql, params, returning) => leaves.executeSQL({ sql, params, opts: { db: null, write: { returning }, whereDynamic: null, guard: null } } as never, {} as never),
    own: async (sql) => void [db, otherDb].forEach((d) => d.exec(sql)),
  });

  configurePgDeboxTypeParsers(pg.types);
  const { host, port, database, user, password } = pgConfig;
  const pgPool = new pg.Pool({ host, port, database, user, password, max: 3 });
  const pgOwn = new pg.Pool({ host, port, database, user, password, max: 1 });
  engines.push(asyncEngine('postgres', pgConnectionPool(pgPool), (sql) => pgOwn.query(sql), async () => (await pgOwn.query(SELECT)).rows));

  const my = { host: mysqlConfig.host, port: mysqlConfig.port, database: mysqlConfig.database, user: mysqlConfig.user, password: mysqlConfig.password, allowPublicKeyRetrieval: true };
  const myPool = mysql.createPool({ ...my, connectionLimit: 3, ...mysqlDeboxPoolOptions });
  const myOwn = mysql.createPool({ ...my, connectionLimit: 1 });
  engines.push(asyncEngine('mysql', mysqlConnectionPool(myPool), (sql) => myOwn.query(sql), async () => (await myOwn.query(SELECT))[0] as { id: unknown; v: unknown }[]));

  for (const e of engines.slice(1)) await e.own(`CREATE TABLE ${T} (id INT PRIMARY KEY, v INT NOT NULL)`);
  closers.push(() => db.close(), () => otherDb.close(), () => pgPool.end(), () => pgOwn.end(), () => myPool.end(), () => myOwn.end());
});

afterAll(async () => {
  for (const e of engines) await e.own(`DROP TABLE IF EXISTS ${T}`);
  for (const close of closers) await close();
  await closeAllPools();
});

/** `v` is what the row 1 holds when a test starts. */
beforeEach(async () => {
  for (const e of engines) {
    await e.own(`DELETE FROM ${T}`);
    if (e.name !== 'sqlite') await e.own(`INSERT INTO ${T} (id, v) VALUES (1, 10)`);
    else await e.tx(() => (e.rt as SqlRuntime).run(e.rt.statement(`INSERT INTO ${T} (id, v) VALUES (1, 10)`, { write: true }), []));
    e.taken();
  }
});

/** Every statement the middlewares saw, by its first word. */
let seen: string[] = [];
let stop: () => void;
beforeEach(() => {
  seen = [];
  stop = use(createMiddleware({
    execute(next: (sql: string, params?: readonly unknown[]) => unknown, sql: string, params: readonly unknown[]) {
      seen.push(sql.trim().split(/\s+/)[0].toUpperCase());
      return next(sql, params);
    },
  }));
});
afterEach(() => stop());

const run = (rt: Runtime, sql: string, params: readonly unknown[] = []) => (rt as AsyncSqlRuntime).run(rt.statement(sql, { write: true }), params);
const query = (rt: Runtime, sql: string, params: readonly unknown[] = []) => (rt as AsyncSqlRuntime).query(rt.statement(sql), params);
const outcome = async (body: () => unknown): Promise<unknown> => {
  try {
    return await body();
  } catch (e) {
    return e;
  }
};
const forEachEngine = async (check: (e: Engine) => Promise<void>): Promise<void> => {
  for (const e of engines) {
    try {
      await check(e);
    } catch (cause) {
      throw new Error(`${e.name}: ${(cause as Error).message}`, { cause });
    }
  }
};

/** Every way generated code, and code beside it, issues a write that is declared as one. */
const WRITES: readonly (readonly [string, (e: Engine) => unknown, stored: string])[] = [
  ['insert', (e) => run(e.rt, `INSERT INTO ${T} (id, v) VALUES (?, ?)`, [2, 20]), '1=10 2=20'],
  ['insert many', (e) => run(e.rt, `INSERT INTO ${T} (id, v) VALUES (2, 20), (3, 30)`), '1=10 2=20 3=30'],
  ['update', (e) => run(e.rt, `UPDATE ${T} SET v = ? WHERE id = 1`, [11]), '1=11'],
  ['delete', (e) => run(e.rt, `DELETE FROM ${T} WHERE id = 1`), ''],
  ['upsert', (e) => run(e.rt, e.name === 'mysql' ? `INSERT INTO ${T} (id, v) VALUES (1, 12) ON DUPLICATE KEY UPDATE v = 12` : `INSERT INTO ${T} (id, v) VALUES (1, 12) ON CONFLICT (id) DO UPDATE SET v = 12`), '1=12'],
  ['returning', (e) => (e.rt as AsyncSqlRuntime).query(e.rt.statement(`INSERT INTO ${T} (id, v) VALUES (?, ?) RETURNING id, v${e.name === 'mysql' ? ' /*scp:pk=id;ai=*/' : ''}`, { write: true }), [4, 40]), '1=10 4=40'],
  ['queryWhere', (e) => (e.rt as AsyncSqlRuntime).queryWhere(e.rt.statement(`UPDATE ${T} SET v = 13`, { write: true }), [], { frags: [{ skipped: false, sql: 'id = ?', params: [1n] }], lead: 'WHERE', tail: e.name === 'mysql' ? '' : ' RETURNING id', tailParams: [] } as never), '1=13'],
  ['leaf', (e) => e.leaf(`INSERT INTO ${T} (id, v) VALUES (5, 50)`, [], false), '1=10 5=50'],
  ['leaf returning', (e) => e.leaf(`INSERT INTO ${T} (id, v) VALUES (?, ?) RETURNING id${e.name === 'mysql' ? ' /*scp:pk=id;ai=*/' : ''}`, [6, 60], true), '1=10 6=60'],
  ['runGuarded', (e) => e.guarded(`INSERT INTO ${T} (id, v) VALUES (7, 70)`), '1=10 7=70'],
];

describe('a write outside a transaction', () => {
  it.each(WRITES)('%s: fails before any SQL, middleware or connection', (_what, write) =>
    forEachEngine(async (e) => {
      seen = [];
      const failure = await outcome(() => write(e));
      expect(failure).toBeInstanceOf(WriteOutsideTransactionError);
      expect((failure as Error).message).toMatch(/requires a transaction\. Call it inside transaction\(\)\.$/);
      expect((failure as Error).message).not.toContain(T);
      expect(sqlFailureOf(failure)).toEqual({ kind: 'write_outside_transaction', code: '', cause: failure });
      expect([seen, e.taken(), await e.stored()]).toEqual([[], 0, ['1=10']]);
    }));

  it.each(WRITES)('%s: runs inside one', (_what, write, stored) =>
    forEachEngine(async (e) => {
      await e.tx(() => write(e));
      expect((await e.stored()).join(' ')).toBe(stored);
    }));

  // @verifies FR-308
  it("another context's transaction does not hold it", () =>
    forEachEngine(async (e) => {
      for (const [, write] of WRITES) expect(await outcome(() => e.tx(() => write(e), e.other))).toBeInstanceOf(WriteOutsideTransactionError);
      expect(await e.stored()).toEqual(['1=10']);
    }));

  it('DBModel and generated code do not share one, also on the same database', () =>
    forEachEngine(async (e) => {
      const Base = DBModel.createDBBase({ sqlite: sqliteConfig, postgres: pgConfig, mysql: mysqlConfig }[e.name]);
      @model(T)
      class RowModel extends Base {
        @column.number({ primaryKey: true }) id?: number;
        @column.number() v?: number;
      }
      const Row = RowModel.asModel();
      const generated = () => run(e.rt, `INSERT INTO ${T} (id, v) VALUES (2, 20)`);
      const modelled = () => Row.create([[Row.id, 3], [Row.v, 30]]);
      expect(await outcome(() => Base.transaction(async () => generated()))).toBeInstanceOf(WriteOutsideTransactionError);
      expect(await outcome(() => e.tx(modelled))).toBeInstanceOf(WriteOutsideTransactionError);
      expect(await e.stored()).toEqual(['1=10']);
    }));

  // @verifies FR-306
  it('a read-only scope refuses it, inside a transaction too', () =>
    forEachEngine(async (e) => {
      for (const [what, write] of WRITES) {
        for (const scoped of [withReadOnly, withWriter]) {
          for (const failure of [await outcome(() => scoped(async () => write(e))), await outcome(() => e.tx(() => scoped(async () => write(e))))]) {
            expect(failure, what).toBeInstanceOf(WriteInReadOnlyContextError);
            expect(sqlFailureOf(failure)).toMatchObject({ kind: 'write_in_read_only_context' });
          }
        }
      }
      expect(await e.stored()).toEqual(['1=10']);
    }));

  it('a read needs none', () => forEachEngine(async (e) => expect(await query(e.rt, `SELECT v FROM ${T}`)).toEqual([{ v: 10n }])));
});

describe('a transaction the caller began', () => {
  it('better-sqlite3: the driver tells of it, and the caller undoes or keeps the write', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE ${T} (id INT, v INT)`);
    const rt = new SqlRuntime({ exec: contextForDriver(db), dialect: 'sqlite' });
    const insert = rt.statement(`INSERT INTO ${T} (id, v) VALUES (1, 1)`, { write: true });
    const count = () => rt.query(rt.statement(`SELECT count(*) AS n FROM ${T}`), [])[0].n;
    db.exec('BEGIN');
    rt.run(insert, []);
    db.exec('ROLLBACK');
    expect(count()).toBe(0n);
    db.transaction(() => rt.run(insert, []))();
    expect(count()).toBe(1n);
    expect(() => rt.run(insert, [])).toThrow(WriteOutsideTransactionError);
    db.close();
  });
});

describe('inside a transaction (postgres, mysql)', () => {
  const servers = (check: (e: Engine) => Promise<void>) => forEachEngine(async (e) => (e.name === 'sqlite' ? undefined : check(e)));

  it('every statement runs on one connection between one BEGIN and one COMMIT, and all of it is kept or none', () =>
    servers(async (e) => {
      const work = async () => {
        await run(e.rt, `INSERT INTO ${T} (id, v) VALUES (2, 20)`);
        expect(format((await query(e.rt, SELECT)) as never)).toEqual(['1=10', '2=20']); // its own rows
        expect(await e.stored()).toEqual(['1=10']); // which nobody else sees yet
        await e.tx(() => run(e.rt, `UPDATE ${T} SET v = 21 WHERE id = 2`)); // joins
        await Promise.all([query(e.rt, SELECT), run(e.rt, `DELETE FROM ${T} WHERE id = 1`), query(e.rt, SELECT)]);
      };
      seen = [];
      e.taken();
      expect(await outcome(() => e.tx(async () => { await work(); throw new Error('undo'); }))).toMatchObject({ message: 'undo' });
      expect([e.taken(), await e.stored()]).toEqual([1, ['1=10']]);
      expect(seen).toEqual(['BEGIN', 'INSERT', 'SELECT', 'UPDATE', 'SELECT', 'DELETE', 'SELECT', 'ROLLBACK']);
      seen = [];
      await e.tx(work);
      expect([e.taken(), await e.stored()]).toEqual([1, ['2=21']]);
      expect(seen.filter((word) => /BEGIN|COMMIT|ROLLBACK/.test(word))).toEqual(['BEGIN', 'COMMIT']);
    }));

  it('a write that outlives it is refused as before', () =>
    servers(async (e) => {
      let late: Promise<unknown> | undefined;
      let go: () => void = () => undefined;
      const settled = new Promise<void>((resolve) => { go = resolve; });
      await e.tx(() => { late = settled.then(() => outcome(() => run(e.rt, `INSERT INTO ${T} (id, v) VALUES (8, 80)`))); });
      go();
      expect(await late).toBeInstanceOf(TransactionClosedError);
      expect(await e.stored()).toEqual(['1=10']);
    }));

  it('whatever it fails with, no transaction is left open on a connection', () =>
    servers(async (e) => {
      const failures: readonly (() => unknown)[] = [
        () => run(e.rt, `INSERT INTO ${T} (id, v) VALUES (1, 1)`), // a constraint
        () => query(e.rt, 'SELECT nothing FROM nowhere'),
        () => (e.rt as AsyncSqlRuntime).query(e.rt.statement(`SELECT id FROM ${T}`, { guard: { limit: 0, model: 'm', relation: 'r' } }), []),
        () => { throw new TypeError('a row of another type'); },
      ];
      for (const fail of failures) {
        const failure = await outcome(() => e.tx(async () => { await run(e.rt, `UPDATE ${T} SET v = 99 WHERE id = 1`); await fail(); }));
        expect(failure).toBeInstanceOf(Error);
        await e.own(`UPDATE ${T} SET v = 10 WHERE id = 1`); // waits for ever on a lock that is left
        expect(await e.stored()).toEqual(['1=10']);
      }
      expect(await outcome(() => e.tx(failures[2]))).toBeInstanceOf(LimitExceededError);
    }));
});

describe('where it goes with a replica (postgres)', () => {
  let places: Places;
  beforeAll(async () => { places = await postgresPlaces(2); });
  afterAll(() => places.drop());

  // @verifies FR-307
  it('a transaction is all on the writer; a read outside is on the reader, but for a while after a commit', async () => {
    const [writer, reader] = places.all;
    const pools = [writer, reader].map(({ config: { host, port, database, user, password } }) => new pg.Pool({ host, port, database, user, password, max: 2 }));
    let now = 0;
    const ctx = new PooledAsyncContext({
      registry: ConnectionRegistry.fromDefault({ writer: pgConnectionPool(pools[0]), reader: pgConnectionPool(pools[1]) }).build(),
      sticky: new WriterStickyClock({ writerStickyDuration: 1000, now: () => now }),
    });
    const rt = new AsyncSqlRuntime({ execAsync: ctx, dialect: 'postgres' });
    const insert = (name: string) => rt.run(rt.statement('INSERT INTO place_rows (name) VALUES (?)', { write: true }), [name]);
    const names = async () => (await rt.query(rt.statement('SELECT name FROM place_rows ORDER BY name'), [])).map((r) => r.name);
    await pools[1].query("INSERT INTO place_rows (name) VALUES ('replica')");

    await Middleware.run(async () => {
      await expect(insert('outside')).rejects.toBeInstanceOf(WriteOutsideTransactionError);
      expect(await names()).toEqual(['replica']);
      await transaction(ctx, async () => {
        await insert('inside');
        expect(await names()).toEqual(['inside']);
      });
      expect(await names()).toEqual(['inside']);
      now += 1001;
      expect(await names()).toEqual(['replica']);
    });
    expect([await writer.stored(), await reader.stored()]).toEqual([['inside'], ['replica']]);
    for (const pool of pools) await pool.end();
  });
});
