/**
 * MySQL has no RETURNING: `returning: true` must give EXACTLY the primary keys of the rows the write wrote, as PostgreSQL
 * and SQLite do, and reads no more than that takes (src/scp/makesql/mysql-returning.ts).
 *
 * Requires live MySQL (:3307): `npm run docker:livedb:up`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import mysql from 'mysql2/promise';
import { closeAllPools, column, DBModel, dbRaw, Middleware, model, SKIP, type ColumnsOf } from '../../src';
import { mysqlConfig } from '../helpers/setup';

/** Unique per run: other sessions share the database (a model's table name is fixed when the class is declared). */
const name = (what: string): string => `myret_${what}_${process.pid}`;
const TABLES = { accts: name('accts'), codes: name('codes'), pairs: name('pairs'), prices: name('prices'), jobs: name('jobs'), moves: name('moves'), frees: name('frees'), names: name('names'), amounts: name('amounts'), times: name('times'), blobs: name('blobs') };

// Models found by `code`, which is not their primary key; all but `Free` have a default filter.
@model(TABLES.moves, { filter: () => [[Move.archived, 0]] })
class MoveModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() code?: string;
  @column.bigint() archived?: bigint;
}
const Move = MoveModel as typeof MoveModel & ColumnsOf<MoveModel>;

@model(TABLES.frees)
class FreeModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() code?: string;
  @column.bigint() archived?: bigint;
}
const Free = FreeModel as typeof FreeModel & ColumnsOf<FreeModel>;

@model(TABLES.names, { filter: () => [[Name.archived, 0]] })
class NameModel extends DBModel {
  @column.text({ primaryKey: true }) id?: string;
  @column.text() code?: string;
  @column.bigint() archived?: bigint;
}
const Name = NameModel as typeof NameModel & ColumnsOf<NameModel>;

@model(TABLES.amounts, { filter: () => [[Amount.archived, 0]] })
class AmountModel extends DBModel {
  @column.decimal({ primaryKey: true }) id?: string;
  @column.text() code?: string;
  @column.bigint() archived?: bigint;
}
const Amount = AmountModel as typeof AmountModel & ColumnsOf<AmountModel>;

@model(TABLES.times, { filter: () => [[Time.archived, 0]] })
class TimeModel extends DBModel {
  @column.datetime({ primaryKey: true }) id?: string;
  @column.text() code?: string;
  @column.bigint() archived?: bigint;
}
const Time = TimeModel as typeof TimeModel & ColumnsOf<TimeModel>;

@model(TABLES.blobs, { filter: () => [[Blob.archived, 0]] })
class BlobModel extends DBModel {
  @column.passthrough({ primaryKey: true }) id?: unknown;
  @column.text() code?: string;
  @column.bigint() archived?: bigint;
}
const Blob = BlobModel as typeof BlobModel & ColumnsOf<BlobModel>;

@model(TABLES.accts)
class AcctModel extends DBModel {
  @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
  @column.text() email?: string;
  @column.bigint() tenant?: bigint;
  @column.text() name?: string;
}
const Acct = AcctModel as typeof AcctModel & ColumnsOf<AcctModel>;
const ACCTS = '(id BIGINT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(64) NOT NULL, tenant BIGINT NOT NULL, name VARCHAR(64), UNIQUE KEY uq (email, tenant))';

@model(TABLES.codes)
class CodeModel extends DBModel {
  @column.text({ primaryKey: true }) code?: string;
  @column.text() email?: string;
  @column.text() owner?: string;
}
const Code = CodeModel as typeof CodeModel & ColumnsOf<CodeModel>;
const CODES = '(code VARCHAR(36) PRIMARY KEY, email VARCHAR(64), owner VARCHAR(64), UNIQUE KEY uq (email))';

@model(TABLES.pairs)
class PairModel extends DBModel {
  @column.bigint({ primaryKey: true }) tenant?: bigint;
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
}
const Pair = PairModel as typeof PairModel & ColumnsOf<PairModel>;
const PAIRS = '(tenant BIGINT NOT NULL, id BIGINT NOT NULL, name VARCHAR(64), PRIMARY KEY (tenant, id))';

@model(TABLES.prices)
class PriceModel extends DBModel {
  @column.decimal({ primaryKey: true }) price?: string;
  @column.text() name?: string;
}
const Price = PriceModel as typeof PriceModel & ColumnsOf<PriceModel>;

@model(TABLES.jobs)
class JobModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() state?: string;
}
const Job = JobModel as typeof JobModel & ColumnsOf<JobModel>;

let raw: mysql.Pool;
const MY = {
  host: process.env.TEST_MYSQL_HOST || 'localhost',
  port: parseInt(process.env.TEST_MYSQL_PORT || '3307', 10),
  database: process.env.TEST_MYSQL_DB || 'testdb',
  user: process.env.TEST_MYSQL_USER || 'testuser',
  password: process.env.TEST_MYSQL_PASSWORD || 'testpass',
  allowPublicKeyRetrieval: true, // MySQL 8 default auth without TLS, against the local test server only
};

beforeAll(async () => {
  raw = mysql.createPool({ ...MY, connectionLimit: 4 });
  await raw.query('SELECT 1'); // fail-closed: no server ⇒ the hook throws, the file never passes
});
afterAll(async () => {
  for (const t of Object.values(TABLES)) await raw?.query(`DROP TABLE IF EXISTS ${t}`);
  await raw?.end();
});

const table = async (t: string, ddl: string): Promise<void> => {
  await raw.query(`DROP TABLE IF EXISTS ${t}`);
  await raw.query(`CREATE TABLE ${t} ${ddl}`);
};
const rowsOf = async (sql: string): Promise<unknown[]> => (await raw.query(sql))[0] as unknown[];

/** Poll the server until a thread runs a statement that starts with `prefix`, and let it block. */
async function untilRunning(c: mysql.Connection, prefix: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const [rows] = await c.query('SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE INFO LIKE ?', [`${prefix}%`]);
    if (Number((rows as { n: number }[])[0].n) > 0) return void (await new Promise((r) => setTimeout(r, 300)));
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`no thread ever ran '${prefix}…'`);
}

/** Another session, in a transaction of its own until `COMMIT`. */
async function meanwhile<R>(fn: (other: mysql.Connection) => Promise<R>): Promise<R> {
  const other = await mysql.createConnection(MY);
  try {
    await other.query('BEGIN');
    return await fn(other);
  } finally {
    await other.end();
  }
}

// A registered middleware takes the statements of DBModel over the driver of `src/drivers/mysql.ts`; without one they take the SCP pool.
// @verifies CRUD-4-1, CRUD-3-01
describe.each(['scp pool', 'driver'])('returning: true on MySQL (%s)', (route) => {
  let unregister = (): void => undefined;
  beforeAll(() => {
    DBModel.setConfig(mysqlConfig);
    if (route === 'driver') unregister = DBModel.use(DBModel.createMiddleware({}));
  });
  afterAll(async () => {
    unregister();
    await closeAllPools();
  });
  const write = <R>(fn: () => Promise<R>): Promise<R> => Middleware.run(() => DBModel.transaction(fn));
  const keys = async (fn: () => Promise<{ values: unknown[][] } | null>): Promise<unknown[][]> => (await write(fn))!.values;
  const returning = true as const;

  it('reads nothing where the key is known, and once where it is not', async () => {
    const FIRST = 9007199254740993n; // past 2^53
    await table(TABLES.accts, `${ACCTS} AUTO_INCREMENT = ${FIRST}`);
    await table(TABLES.codes, CODES);
    await table(TABLES.pairs, PAIRS);
    await table(TABLES.prices, '(price DECIMAL(10, 2) PRIMARY KEY, name VARCHAR(9))');
    await write(async () => {
      const selects = async (): Promise<number> => Number((await DBModel.execute("SHOW SESSION STATUS LIKE 'Com_select'")).rows[0].Value);
      const acct = (email: string, more: readonly (readonly [never, unknown])[] = []) => [[Acct.email, email], [Acct.tenant, 1n], ...more] as never;
      const upsert = { returning, onConflict: [Acct.email, Acct.tenant], onConflictUpdate: 'all' } as never;
      const steps: [string, () => Promise<{ values: unknown[][] } | null>, unknown[][], number][] = [
        ['create', () => Acct.create(acct('a'), { returning }), [[FIRST]], 0],
        ['create with its own id', () => Acct.create(acct('b', [[Acct.id as never, 7n]]), { returning }), [[7n]], 0],
        ['create with the id left to MySQL', () => Acct.create(acct('c', [[Acct.id as never, 0n]]), { returning }), [[FIRST + 1n]], 0],
        ['createMany', () => Acct.createMany([acct('d'), acct('e')], { returning }), [[FIRST + 2n], [FIRST + 3n]], 2],
        ['createMany with its own ids', () => Acct.createMany([acct('f', [[Acct.id as never, 20n]]), acct('g', [[Acct.id as never, 10n]])], { returning }), [[20n], [10n]], 0],
        ['upsert by another key, the row is there', () => Acct.create(acct('b', [[Acct.name as never, 'x']]), upsert), [[7n]], 1],
        ['upsert of a list by another key', () => Acct.createMany([acct('b', [[Acct.name as never, 'y']]), acct('h', [[Acct.name as never, 'y']])], upsert), [[7n], [expect.any(BigInt)]], 1],
        ['upsert by the key, the row is there as it is written', () => Acct.create(acct('b', [[Acct.id as never, 7n]]), { returning, onConflict: Acct.id, onConflictUpdate: [Acct.email] } as never), [[7n]], 0],
        ['create of a text key', () => Code.create([[Code.code, 'X1'], [Code.owner, 'mine']], { returning }), [['X1']], 0],
        ['create of a composite key', () => Pair.create([[Pair.tenant, 2n], [Pair.id, FIRST]], { returning }), [[2n, FIRST]], 0],
        ['createMany of a composite key', () => Pair.createMany([[[Pair.tenant, 3n], [Pair.id, 2n]], [[Pair.tenant, 3n], [Pair.id, 1n]]], { returning }), [[3n, 2n], [3n, 1n]], 0],
        ['create of a key MySQL rounds', () => Price.create([[Price.price, '1.005']], { returning }), [], 1],
        ['create of a key MySQL writes another way', () => Price.create([[Price.price, '2']], { returning }), [['2.00']], 1],
        ['createMany of a key MySQL writes another way', () => Price.createMany([[[Price.price, '4']], [[Price.price, '3.5']]], { returning }), [['3.50'], ['4.00']], 1],
        ['update', () => Acct.update([[Acct.tenant, 1n]], [[Acct.name, 'z']], { returning }), [[7n], [10n], [20n], [FIRST], [FIRST + 1n], [FIRST + 2n], [FIRST + 3n], [expect.any(BigInt)]], 1],
        ['update that writes the key as it is', () => Pair.update([[Pair.tenant, 2n], [Pair.id, FIRST]], [[Pair.id, FIRST], [Pair.name, 'k']], { returning }), [[2n, FIRST]], 1],
        ['update of no row', () => Acct.update([[Acct.tenant, 9n]], [[Acct.name, 'z']], { returning }), [], 1],
        ['updateMany', () => Pair.updateMany([[[Pair.tenant, 3n], [Pair.id, 2n], [Pair.name, 'n']], [[Pair.tenant, 9n], [Pair.id, 2n], [Pair.name, 'n']], [[Pair.tenant, 3n], [Pair.id, 2n], [Pair.name, 'm']]], { keyColumns: [Pair.tenant, Pair.id], returning }), [[3n, 2n]], 1],
        ['delete', () => Acct.delete([[Acct.id, [7n, 10n, 11n]]], { returning }), [[7n], [10n]], 1],
      ];
      for (const [what, run, want, count] of steps) {
        const before = await selects();
        if (what === 'create of a key MySQL rounds') await expect(run(), what).rejects.toThrow(/wrote 1 row\(s\), and 0 key\(s\)/);
        else expect((await run())!.values, what).toEqual(want);
        expect((await selects()) - before, what).toBe(count);
      }
    });
  });

  // @verifies FR-009-06
  it('refuses, before it sends anything, what MySQL cannot answer', async () => {
    await table(TABLES.accts, ACCTS);
    await table(TABLES.codes, CODES);
    await write(async () => {
      await expect(Code.create([[Code.owner, 'x']], { returning })).rejects.toThrow("'code' needs a value");
      await expect(Acct.update([[Acct.id, 1n]], [[Acct.id, 2n]], { returning })).rejects.toThrow('MySQL cannot return the primary key of an update that changes it');
    });
    expect(await rowsOf(`SELECT id FROM ${TABLES.accts}`)).toEqual([]);
  });

  describe('a list where MySQL makes the value of some ids, by 0 or NULL', () => {
    const START = 1000n;
    const fresh = async (): Promise<void> => table(TABLES.accts, `${ACCTS} AUTO_INCREMENT = ${START}`);
    const row = (i: number, id: bigint | null, email = `e${i}`) => [[Acct.id, id as never], [Acct.email, email], [Acct.tenant, 1n], [Acct.name, `n${i}`]] as const;
    /** What each row the keys name holds, in the order of the keys. */
    const read = async (got: unknown[][]): Promise<unknown[]> => Promise.all(got.map(async ([id]) => ((await rowsOf(`SELECT name FROM ${TABLES.accts} WHERE id = ${String(id)}`)) as { name: string }[])[0]?.name));
    const HOWS: [string, object][] = [
      ['a plain createMany', {}],
      ['onConflictIgnore', { onConflict: [Acct.email, Acct.tenant], onConflictIgnore: true }],
      ['an upsert by the id', { onConflict: Acct.id, onConflictUpdate: [Acct.name] }],
    ];
    const LISTS: (bigint | null)[][] = [
      [0n, 0n], [0n, 5n], [5n, 0n], [0n, 5000n, 0n], [null, 5000n, 0n], [5000n, 0n, 0n], [null, 5000n, null], [null, 0n, null], [5n, 6000n, 0n, 7n],
    ];

    it.each(HOWS)('%s gives the key of every record, in the order given, and writes each id that is given', async (_what, how) => {
      for (const ids of LISTS) {
        await fresh();
        const got = await keys(() => Acct.createMany(ids.map((id, i) => row(i, id)), { ...how, returning } as never));
        const shown = ids.map(String).join();
        expect(await read(got), shown).toEqual(ids.map((_, i) => `n${i}`));
        expect(got.map(([id]) => id).filter((_, i) => ids[i]), shown).toEqual(ids.filter(Boolean));
      }
    });

    it('onConflictIgnore gives no key for a record it leaves out', async () => {
      for (const ids of [[0n, 0n, 0n], [0n, 5000n, 0n], [5000n, 0n, 0n], [null, null, null], [0n, 0n, 5000n]]) {
        await fresh();
        await raw.query(`INSERT INTO ${TABLES.accts} (id, email, tenant, name) VALUES (7, 'there', 1, 'kept')`);
        const rows = ids.map((id, i) => row(i, id, i === 1 ? 'there' : undefined));
        const got = await keys(() => Acct.createMany(rows, { onConflict: [Acct.email, Acct.tenant], onConflictIgnore: true, returning }));
        expect(await read(got), ids.map(String).join()).toEqual(['n0', 'n2']);
      }
      // Two records of the list have one email, and each has the id 0: the first is written.
      await fresh();
      const twice = [row(0, 0n), row(1, 0n, 'e0'), row(2, 0n)];
      expect(await read(await keys(() => Acct.createMany(twice, { onConflict: [Acct.email, Acct.tenant], onConflictIgnore: true, returning })))).toEqual(['n0', 'n2']);
    });

    it('an upsert by the id of a row that is there and one that is new gives both', async () => {
      for (const ids of [[7n, 0n], [0n, 7n], [7n, null], [null, 7n]]) {
        await fresh();
        await raw.query(`INSERT INTO ${TABLES.accts} (id, email, tenant, name) VALUES (7, 'there', 1, 'kept')`);
        const rows = ids.map((id, i) => row(i, id));
        const got = await keys(() => Acct.createMany(rows, { onConflict: Acct.id, onConflictUpdate: [Acct.name], returning } as never));
        expect(await read(got), ids.map(String).join()).toEqual(['n0', 'n1']);
      }
    });

    // @verifies FR-009-06
    it('an upsert by the id fails where a record with the id 0 updates a row by another key', async () => {
      await fresh();
      await raw.query(`INSERT INTO ${TABLES.accts} (id, email, tenant, name) VALUES (7, 'e1', 1, 'kept')`);
      await expect(write(() => Acct.createMany([row(0, 0n), row(1, 0n)], { onConflict: Acct.id, onConflictUpdate: [Acct.name], returning } as never))).rejects.toThrow(/wrote \d+ row\(s\), and \d+ key\(s\)/);
      expect(await rowsOf(`SELECT id, name FROM ${TABLES.accts}`)).toEqual([{ id: 7, name: 'kept' }]);
    });

    it('a create of one record with the id 0 gives the number MySQL made', async () => {
      for (const [what, how] of HOWS) {
        await fresh();
        expect(await keys(() => Acct.create(row(0, 0n), { ...how, returning } as never)), what).toEqual([[START]]);
      }
    });

    it('with NO_AUTO_VALUE_ON_ZERO, where 0 is the id, no other row is named', async () => {
      await fresh();
      await raw.query(`INSERT INTO ${TABLES.accts} (id, email, tenant, name) VALUES (7, 'there', 1, 'kept')`);
      const zero = <R>(fn: () => Promise<R>): Promise<R> => write(async () => {
        await DBModel.execute("SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_AUTO_VALUE_ON_ZERO')");
        try {
          return await fn();
        } finally {
          await DBModel.execute('SET SESSION sql_mode = DEFAULT');
        }
      });
      for (const [what, how] of HOWS) {
        const list = zero(() => Acct.createMany([row(0, 0n), row(1, 5000n)], { ...how, returning } as never));
        await expect(list, what).rejects.toThrow(/wrote \d+ row\(s\), and \d+ key\(s\)/);
        expect((await zero(() => Acct.create(row(0, 0n), { ...how, returning } as never)))!.values, what).toEqual([[0n]]);
        await raw.query(`DELETE FROM ${TABLES.accts} WHERE id = 0`);
      }
    });
  });

  it('a composite key is matched on every column: another tenant has a row that shares one', async () => {
    await table(TABLES.accts, ACCTS);
    await raw.query(`INSERT INTO ${TABLES.accts} (email, tenant, name) VALUES ('a@x', 2, 'victim')`);
    const mine = [[Acct.email, 'a@x'], [Acct.tenant, 1n], [Acct.name, 'mine']] as const;
    const how = { onConflict: [Acct.email, Acct.tenant], onConflictUpdate: 'all', returning } as never;
    expect(await keys(() => Acct.create(mine, how))).toEqual([[2n]]);
    expect(await keys(() => Acct.createMany([mine], how))).toEqual([[2n]]);
    await table(TABLES.pairs, PAIRS);
    await raw.query(`INSERT INTO ${TABLES.pairs} VALUES (2, 7, 'victim')`);
    expect(await keys(() => Pair.updateMany([[[Pair.id, 7n], [Pair.tenant, 1n], [Pair.name, 'hijack']]], { keyColumns: [Pair.id, Pair.tenant], returning }))).toEqual([]);
    expect(await rowsOf(`SELECT name FROM ${TABLES.pairs}`)).toEqual([{ name: 'victim' }]);
  });

  describe('updateMany that writes the primary key gives the new keys of the rows it wrote, and no other', () => {
    /** Rows `a` and `c`, and `b`, which the default filter excludes. */
    const seeded = async (t: string, id = 'BIGINT', ids: readonly unknown[] = [1, 2, 3]): Promise<void> => {
      await table(t, `(id ${id} PRIMARY KEY, code VARCHAR(8) NOT NULL, archived BIGINT NOT NULL)`);
      for (const [i, code] of ['a', 'b', 'c'].entries()) await raw.query(`INSERT INTO ${t} VALUES (?, ?, ?)`, [ids[i], code, code === 'b' ? 1 : 0]);
    };
    const stored = async (t: string): Promise<unknown[][]> => ((await rowsOf(`SELECT CAST(id AS CHAR) AS id, code, archived FROM ${t} ORDER BY code`)) as { id: string; code: string; archived: number }[]).map((r) => [r.id, r.code, Number(r.archived)]);
    const moves = (rows: readonly (readonly [string, unknown, bigint?])[], m: typeof Move = Move) => () =>
      m.updateMany(rows.map(([code, id, archived]) => [[m.code, code], [m.id, id as never], [m.archived, (archived ?? SKIP) as never]] as const), { keyColumns: m.code, returning });

    it.each<[string, readonly (readonly [string, unknown, bigint?])[], bigint[], unknown[][]]>([
      ['written as it is', [['a', 1n], ['b', 2n]], [1n], [['1', 'a', 0], ['2', 'b', 1], ['3', 'c', 0]]],
      ['changed', [['a', 11n], ['b', 12n], ['c', 13n]], [11n, 13n], [['11', 'a', 0], ['2', 'b', 1], ['13', 'c', 0]]],
      ['left out of some records', [['a', SKIP], ['b', SKIP], ['c', 13n]], [1n, 13n], [['1', 'a', 0], ['2', 'b', 1], ['13', 'c', 0]]],
      ['written with the column of the filter', [['a', SKIP, 1n], ['b', 12n, 0n], ['c', 13n, 1n]], [1n, 13n], [['1', 'a', 1], ['2', 'b', 1], ['13', 'c', 1]]],
    ])('%s', async (_what, rows, got, after) => {
      await seeded(TABLES.moves);
      expect(await keys(moves(rows))).toEqual(got.map((k) => [k]));
      expect(await stored(TABLES.moves)).toEqual(after);
    });

    it('with no default filter', async () => {
      await seeded(TABLES.frees);
      expect(await keys(moves([['a', 11n], ['b', SKIP]], Free))).toEqual([[2n], [11n]]);
      expect(await stored(TABLES.frees)).toEqual([['11', 'a', 0], ['2', 'b', 1], ['3', 'c', 0]]);
    });

    it('an integer past 2^53, and a text key', async () => {
      await seeded(TABLES.moves);
      expect(await keys(moves([['a', 9007199254740993n], ['b', 12n]]))).toEqual([[9007199254740993n]]);
      await seeded(TABLES.names, 'VARCHAR(36)', ['x', 'y', 'z']);
      const rename = () => Name.updateMany([['a', 'Ab '], ['b', 'q']].map(([code, id]) => [[Name.code, code], [Name.id, id]] as const), { keyColumns: Name.code, returning });
      expect(await keys(rename)).toEqual([['Ab ']]);
      expect((await stored(TABLES.names)).map((r) => r[0])).toEqual(['Ab ', 'y', 'z']);
    });

    it('a passthrough key comes in the type of its column', async () => {
      const past = 18446744073709551610n;
      const cases: [string, unknown, unknown][] = [['INT', '11', 11n], ['BIGINT UNSIGNED', String(past), past], ['VARCHAR(20)', '11', '11']];
      for (const [type, next, got] of cases) {
        await seeded(TABLES.blobs, type);
        expect(await keys(() => Blob.updateMany([[[Blob.code, 'a'], [Blob.id, next]]], { keyColumns: Blob.code, returning })), `${type} ${String(next)}`).toEqual([[got]]);
      }
    });

    it('a create returns a passthrough key in the type of its column, as 2.3.12 does', async () => {
      const cases: [string, unknown, unknown, unknown, unknown][] = [['INT', 11, '12', 11n, 12n], ['DECIMAL(10,2)', '9.5', '10', '9.50', '10.00'], ['VARCHAR(20)', 11, 12, '11', '12'], ['BIGINT', 9007199254740993n, 9007199254740995n, 9007199254740993n, 9007199254740995n]];
      const row = (id: unknown, code: string) => [[Blob.id, String(id)], [Blob.code, code], [Blob.archived, 0n]] as const;
      for (const [type, a, b, gotA, gotB] of cases) {
        // A neighbour of the large integers, which a comparison as a DOUBLE would take for one of them.
        const seed = async (): Promise<void> => seeded(TABLES.blobs, type, type === 'BIGINT' ? [9007199254740992n, 1, 2] : [1, 2, 3]);
        await seed();
        expect(await keys(() => Blob.create(row(a, 'x'), { returning })), `create ${type}`).toEqual([[gotA]]);
        await seed();
        expect(await keys(() => Blob.createMany([row(a, 'x'), row(b, 'y')], { returning })), `createMany ${type}`).toEqual([[gotA], [gotB]]);
        await seed();
        expect(await keys(() => Blob.createMany([row(a, 'x'), row(b, 'y')], { returning, onConflict: Blob.id, onConflictUpdate: [Blob.code] })), `upsert ${type}`).toEqual([[gotA], [gotB]]);
      }
    });

    it('returns a key past a BIGINT that updateMany writes, as 2.3.12 does', async () => {
      for (const key of [9223372036854775808n, 18446744073709551610n]) {
        await seeded(TABLES.frees, 'BIGINT UNSIGNED', [key, 2, 3]);
        expect(await keys(() => Free.updateMany([[[Free.id, key], [Free.code, 'n']]], { keyColumns: Free.id, returning })), String(key)).toEqual([[key]]);
      }
    });

    it('returns the bytes of a key declared a text or a decimal that updateMany finds, as 2.3.12 does', async () => {
      const ids = ['001', '2', '3'];
      await seeded(TABLES.names, 'VARBINARY(36)', ids);
      expect(await keys(() => Name.updateMany([[[Name.id, '001'], [Name.code, 'n']]], { keyColumns: Name.id, returning }))).toEqual([[Buffer.from('001')]]);
      expect((await stored(TABLES.names)).map(([id, code]) => [id, code])).toEqual([['2', 'b'], ['3', 'c'], ['001', 'n']]);
      await seeded(TABLES.amounts, 'VARBINARY(36)', ids);
      expect(await keys(() => Amount.updateMany([[[Amount.id, '001'], [Amount.code, 'n']]], { keyColumns: Amount.id, returning }))).toEqual([[Buffer.from('001')]]);
    });

    it('an integer past a BIGINT fails before the write: the key is never another number', async () => {
      await seeded(TABLES.moves, 'BIGINT UNSIGNED');
      await expect(write(moves([['a', 18446744073709551610n]]))).rejects.toThrow('BIGINT value is out of range');
      expect((await stored(TABLES.moves))[0]).toEqual(['1', 'a', 0]);
    });

    it('refuses, under a default filter, a key MySQL does not read as it was written', async () => {
      const refused = 'MySQL cannot return the primary key of an update that changes it';
      await seeded(TABLES.amounts, 'DECIMAL(10, 2)');
      await seeded(TABLES.times, 'DATETIME', ['2026-01-01 00:00:00', '2026-01-02 00:00:00', '2026-01-03 00:00:00']);
      await seeded(TABLES.moves);
      await write(async () => {
        await expect(Amount.updateMany([[[Amount.code, 'a'], [Amount.id, '9.5']]], { keyColumns: Amount.code, returning })).rejects.toThrow(refused);
        await expect(Time.updateMany([[[Time.code, 'a'], [Time.id, '2026-02-01 00:00:00']]], { keyColumns: Time.code, returning })).rejects.toThrow(refused);
        await expect(Blob.updateMany([[[Blob.code, 'a'], [Blob.id, Buffer.from('w')]]], { keyColumns: Blob.code, returning })).rejects.toThrow(refused);
        await expect(Move.updateMany([[[Move.code, 'a'], [Move.id, dbRaw('id + 10') as never]]], { keyColumns: Move.code, returning })).rejects.toThrow(refused);
      });
      expect((await stored(TABLES.amounts))[0]).toEqual(['1.00', 'a', 0]);
      expect((await stored(TABLES.moves))[0]).toEqual(['1', 'a', 0]);
    });
  });

  describe('insert-or-ignore', () => {
    it('gives the row it inserted, and nothing for one that is there', async () => {
      await table(TABLES.accts, ACCTS);
      const acct = (email: string) => Acct.create([[Acct.email, email], [Acct.tenant, 1n]], { onConflict: [Acct.email, Acct.tenant], onConflictIgnore: true, returning } as never);
      expect(await keys(() => acct('a@x'))).toEqual([[1n]]);
      expect(await keys(() => acct('a@x'))).toEqual([]);
      expect((await keys(() => acct('b@x')))).toHaveLength(1);
      await table(TABLES.codes, CODES);
      const code = (c: string, email: string) => Code.create([[Code.code, c], [Code.email, email], [Code.owner, 'mine']], { onConflict: Code.email, onConflictIgnore: true, returning } as never);
      expect(await keys(() => code('u-1', 'a@x'))).toEqual([['u-1']]);
      expect(await keys(() => code('u-2', 'a@x'))).toEqual([]); // the conflict key is taken
      expect(await keys(() => code('u-1', 'b@x'))).toEqual([]); // the primary key is taken
      expect(await rowsOf(`SELECT code FROM ${TABLES.codes}`)).toEqual([{ code: 'u-1' }]);
    });

    it('of a list gives the rows it inserted: not one that is there, by any key, and one that comes twice once', async () => {
      const how = { onConflict: Code.code, onConflictIgnore: true, returning } as const;
      const code = (c: string, email: string | null = null) => [[Code.code, c], [Code.email, email as string], [Code.owner, 'mine']] as const;
      await table(TABLES.codes, CODES);
      await raw.query(`INSERT INTO ${TABLES.codes} VALUES ('X1', 'x', 'victim')`);
      expect(await keys(() => Code.createMany(['X1', 'X2', 'X3', 'X2', 'X4'].map((c) => code(c)), how))).toEqual([['X2'], ['X3'], ['X4']]);
      expect(await keys(() => Code.createMany([code('X5'), code('X6', 'x'), code('X7')], how))).toEqual([['X5'], ['X7']]); // its email is taken
      expect(await keys(() => Code.createMany([code('X9', 'x'), code('X9', 'free'), code('X9', 'late')], how))).toEqual([['X9']]); // the first is left out by its email, so the second is no duplicate
      expect(await rowsOf(`SELECT email FROM ${TABLES.codes} WHERE code = 'X9'`)).toEqual([{ email: 'free' }]);
      expect(await keys(() => Code.createMany([code('X1'), code('X2')], how))).toEqual([]);
      expect(await keys(() => Code.createMany([[...code('X1'), [Code.email, dbRaw("'r'")]], [...code('X8'), [Code.email, dbRaw("'s'")]]] as never, how))).toEqual([['X8']]);
      expect(await rowsOf(`SELECT code, owner FROM ${TABLES.codes} ORDER BY code`)).toEqual(['X1', 'X2', 'X3', 'X4', 'X5', 'X7', 'X8', 'X9'].map((c) => ({ code: c, owner: c === 'X1' ? 'victim' : 'mine' })));

      await table(TABLES.accts, ACCTS);
      await raw.query(`INSERT INTO ${TABLES.accts} (email, tenant) VALUES ('there', 1)`);
      const acct = (email: string) => [[Acct.email, email], [Acct.tenant, 1n]] as const;
      const made = await keys(() => Acct.createMany(['a', 'there', 'b', 'c'].map(acct), { onConflict: [Acct.email, Acct.tenant], onConflictIgnore: true, returning }));
      expect(made).toEqual(((await rowsOf(`SELECT id FROM ${TABLES.accts} WHERE email <> 'there' ORDER BY id`)) as { id: number }[]).map((r) => [BigInt(r.id)]));
      expect(made).toHaveLength(3);
    });

    // @verifies CRUD-5, CRUD-5-01
    it('ignores, or updates, on a duplicate of a unique key that is not the primary key, the one onConflict names', async () => {
      await table(TABLES.codes, CODES);
      await raw.query(`INSERT INTO ${TABLES.codes} VALUES ('u-1', 'a@x', 'first')`);
      // The primary key is new; the email is that of the row that is there.
      const row = [[Code.code, 'u-2'], [Code.email, 'a@x'], [Code.owner, 'second']] as const;
      const there = (): Promise<unknown[]> => rowsOf(`SELECT code, email, owner FROM ${TABLES.codes}`);
      await write(() => Code.create(row, { onConflict: Code.code, onConflictIgnore: true }));
      expect(await there()).toEqual([{ code: 'u-1', email: 'a@x', owner: 'first' }]);
      await write(() => Code.create(row, { onConflict: Code.code, onConflictUpdate: [Code.owner] }));
      expect(await there()).toEqual([{ code: 'u-1', email: 'a@x', owner: 'second' }]);
    });

    // MySQL says what is a duplicate: by the collation of each column, and never for a NULL. An index of the first letters of a
    // column is found by the write alone.
    it.each([
      ['the collation of the column', 'email VARCHAR(64) COLLATE utf8mb4_unicode_ci', 'uq (email)', [['a'], ['c'], ['e'], ['f']]],
      ['a binary collation', 'email VARCHAR(64) COLLATE utf8mb4_bin', 'uq (email)', [['a'], ['b'], ['c'], ['e'], ['f']]],
      ['another character set', 'email VARCHAR(64) CHARACTER SET latin1', 'uq (email)', [['a'], ['c'], ['e'], ['f']]],
      ['two columns', 'email VARCHAR(64) COLLATE utf8mb4_unicode_ci', 'uq (owner, email)', [['a'], ['c'], ['e'], ['f']]],
      ['the first letters of a column', 'email VARCHAR(64) COLLATE utf8mb4_unicode_ci', 'uq (email(2))', [['a'], ['c'], ['e'], ['f']]],
    ])('of a list leaves out a duplicate by an index of its own: %s', async (_what, email, index, made) => {
      await table(TABLES.codes, `(code VARCHAR(36) PRIMARY KEY, ${email}, owner VARCHAR(64), UNIQUE KEY ${index})`);
      await raw.query(`INSERT INTO ${TABLES.codes} VALUES ('there', 'zz', 'mine')`);
      const rows = [['a', 'xy'], ['b', 'XY'], ['c', 'yx'], ['d', 'zz'], ['e', null], ['f', null]].map(([c, e]) => [[Code.code, c], [Code.email, e], [Code.owner, 'mine']]);
      expect(await keys(() => Code.createMany(rows as never, { onConflict: Code.code, onConflictIgnore: true, returning }))).toEqual(made);
      expect(await rowsOf(`SELECT code FROM ${TABLES.codes} WHERE code <> 'there' ORDER BY code`)).toEqual(made.map(([c]) => ({ code: c })));
    });

    // Under READ COMMITTED no lock on an absent key keeps another session from inserting it. A BEFORE INSERT trigger parks OUR
    // insert (owner 'mine') on a row the other session holds, so that its insert of the same key lands exactly there.
    const how = { onConflict: Code.code, onConflictIgnore: true, returning } as const;
    it.each([
      ['a create', (code: string) => Code.create([[Code.code, code], [Code.owner, 'mine']], how)],
      ['a createMany', (code: string) => Code.createMany([[[Code.code, code], [Code.owner, 'mine']]], how)],
    ])('never gives the row another session inserts meanwhile: %s', async (_what, insert) => {
      const gate = name('gate');
      await table(TABLES.codes, CODES);
      await table(gate, '(id INT PRIMARY KEY)');
      await raw.query(`INSERT INTO ${gate} VALUES (1)`);
      await raw.query(`CREATE TRIGGER ${name('park')} BEFORE INSERT ON ${TABLES.codes} FOR EACH ROW BEGIN IF NEW.owner = 'mine' THEN SELECT id INTO @park FROM ${gate} WHERE id = 1 FOR UPDATE; END IF; END`);
      try {
        await meanwhile(async (other) => {
          await other.query(`SELECT id FROM ${gate} WHERE id = 1 FOR UPDATE`);
          const mine = Middleware.run(async () => {
            await DBModel.execute('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED');
            return DBModel.transaction(() => insert('K1'));
          });
          await untilRunning(other, 'SELECT id INTO @park ');
          await raw.query(`INSERT INTO ${TABLES.codes} (code, owner) VALUES ('K1', 'victim')`);
          await other.query('COMMIT');
          expect((await mine)!.values).toEqual([]);
        });
      } finally {
        await raw.query(`DROP TABLE IF EXISTS ${gate}`);
        await closeAllPools(); // the connection of another isolation level
        DBModel.setConfig(mysqlConfig);
      }
      expect(await rowsOf(`SELECT code, owner FROM ${TABLES.codes}`)).toEqual([{ code: 'K1', owner: 'victim' }]);
    });
  });

  // The other session holds a gap lock the bulk insert waits on, takes the next id while it is blocked midway, and commits.
  it('createMany gives its own ids, not the one another session took between them', async () => {
    await table(TABLES.accts, '(id BIGINT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(64) NOT NULL, tenant BIGINT NOT NULL, name VARCHAR(64), UNIQUE KEY uq (email))');
    await raw.query(`INSERT INTO ${TABLES.accts} (email, tenant) VALUES ('seed', 0)`);
    await meanwhile(async (other) => {
      await other.query(`SELECT id FROM ${TABLES.accts} WHERE email = 'k3' FOR UPDATE`);
      const mine = keys(() => Acct.createMany(['k1', 'k2', 'k3', 'k4'].map((k) => [[Acct.email, k], [Acct.tenant, 1n]] as const), { returning }));
      await untilRunning(other, `INSERT INTO ${TABLES.accts} `);
      await other.query(`INSERT INTO ${TABLES.accts} (email, tenant) VALUES ('zz', 2)`);
      await other.query('COMMIT');
      const got = await mine;
      const own = (await rowsOf(`SELECT id FROM ${TABLES.accts} WHERE tenant = 1 ORDER BY id`)) as { id: number }[];
      expect(got).toEqual(own.map((r) => [BigInt(r.id)]));
      expect(own).toHaveLength(4);
    });
    expect(((await rowsOf(`SELECT email FROM ${TABLES.accts} ORDER BY id`)) as { email: string }[]).map((r) => r.email)).toEqual(['seed', 'k1', 'k2', 'k3', 'k4', 'zz']);
  });

  describe('update, updateMany and delete give the rows they wrote', () => {
    const jobs = async (...ids: number[]): Promise<void> => {
      await table(TABLES.jobs, '(id BIGINT PRIMARY KEY, state VARCHAR(16) NOT NULL)');
      for (const id of ids) await raw.query(`INSERT INTO ${TABLES.jobs} VALUES (?, 'open')`, [id]);
    };
    const states = (): Promise<unknown[]> => rowsOf(`SELECT id, state FROM ${TABLES.jobs} ORDER BY id`);

    it('an update that changes what its condition names', async () => {
      await jobs(1, 2);
      expect(await keys(() => Job.update([[Job.state, 'open']], [[Job.state, 'claimed']], { returning }))).toEqual([[1n], [2n]]);
    });

    // Ours waits on row 1, which the other session changes first.
    it.each([
      ['update', `UPDATE ${TABLES.jobs} SET state = 'theirs' WHERE id = 1`, () => Job.update([[Job.state, 'open']], [[Job.state, 'mine']], { returning }), [{ id: 1, state: 'theirs' }, { id: 2, state: 'mine' }]],
      ['updateMany', `DELETE FROM ${TABLES.jobs} WHERE id = 1`, () => Job.updateMany([1n, 2n].map((id) => [[Job.id, id], [Job.state, 'mine']] as const), { keyColumns: Job.id, returning }), [{ id: 2, state: 'mine' }]],
      ['delete', `DELETE FROM ${TABLES.jobs} WHERE id = 1`, () => Job.delete([[Job.id, [1n, 2n]]], { returning }), []],
    ])('%s does not give a row another session took first', async (_what, theirs, ours, left) => {
      await jobs(1, 2);
      await meanwhile(async (other) => {
        await other.query(theirs);
        const mine = keys(ours);
        await untilRunning(other, 'SELECT ');
        await other.query('COMMIT');
        expect(await mine).toEqual([[2n]]);
      });
      expect(await states()).toEqual(left);
    });

    it('a delete does not give a row another session deleted after our snapshot', async () => {
      await jobs(8);
      await write(async () => {
        await DBModel.execute(`SELECT id FROM ${TABLES.jobs}`);
        await raw.query(`DELETE FROM ${TABLES.jobs} WHERE id = 8`);
        expect((await Job.delete([[Job.id, 8n]], { returning }))!.values).toEqual([]);
      });
    });
  });

  it('updateMany gives the primary key as it wrote it, whether it writes, keeps or repeats it', async () => {
    await table(TABLES.accts, ACCTS);
    await raw.query(`INSERT INTO ${TABLES.accts} (id, email, tenant) VALUES (1, 'a', 1), (2, 'b', 1), (3, 'c', 1), (20, 'theirs', 2)`);
    const rows = [[[Acct.email, 'a'], [Acct.id, 10n]], [[Acct.email, 'b'], [Acct.id, SKIP]], [[Acct.email, 'c'], [Acct.id, 3n]], [[Acct.email, 'none'], [Acct.id, 20n]]] as never;
    expect(await keys(() => Acct.updateMany(rows, { keyColumns: Acct.email, returning }))).toEqual([[2n], [3n], [10n]]);
    expect(await rowsOf(`SELECT id, email FROM ${TABLES.accts} ORDER BY id`)).toEqual([{ id: 2, email: 'b' }, { id: 3, email: 'c' }, { id: 10, email: 'a' }, { id: 20, email: 'theirs' }]);
  });

  // Compared as text a BIGINT goes through DOUBLE, and past 2^53 the neighbouring keys in the same double match too. The keys
  // have no index: a lookup in one compares exactly.
  it('compares a BIGINT past 2^53 exactly', async () => {
    const [K1, K14] = [2n ** 60n + 1n, 2n ** 60n + 14n];
    const seed = async (ours: boolean): Promise<void> => {
      await table(TABLES.accts, '(id BIGINT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(64), tenant BIGINT NOT NULL, name VARCHAR(64))');
      for (let i = 1n; i <= 40n; i++) {
        const k = 2n ** 60n + i;
        if (ours || (k !== K1 && k !== K14)) await raw.query(`INSERT INTO ${TABLES.accts} (id, tenant, name) VALUES (?, ?, 'theirs')`, [i.toString(), k.toString()]);
      }
    };
    const rows = [K1, K14].map((k) => [[Acct.tenant, k], [Acct.name, 'mine']] as const);
    await seed(true);
    expect(await keys(() => Acct.updateMany(rows, { keyColumns: Acct.tenant, returning }))).toEqual([[1n], [14n]]);
    await seed(false);
    expect(await keys(() => Acct.createMany(rows, { onConflict: Acct.tenant, onConflictUpdate: 'all', returning } as never))).toHaveLength(2);
  });

  it('a DELETE … RETURNING of the application gives the rows it deleted; another RETURNING goes to MySQL as it is written', async () => {
    await table(TABLES.accts, ACCTS);
    await raw.query(`INSERT INTO ${TABLES.accts} (email, tenant) VALUES ('a', 1), ('b', 1), ('c', 2)`);
    const deleted = await write(() => DBModel.execute(`DELETE FROM ${TABLES.accts} WHERE tenant = ? AND email <> ? RETURNING email, tenant`, [1, 'x']));
    expect(deleted.rows.map((r) => ({ ...r, tenant: Number(r.tenant) }))).toEqual([{ email: 'a', tenant: 1 }, { email: 'b', tenant: 1 }]);
    expect(await rowsOf(`SELECT email FROM ${TABLES.accts}`)).toEqual([{ email: 'c' }]);
    await expect(write(() => DBModel.execute(`INSERT INTO ${TABLES.accts} (email, tenant) VALUES (?, ?) RETURNING id`, ['x', 1]))).rejects.toThrow(/SQL syntax/);
    // Outside a transaction the read and the delete are in one of their own.
    await Middleware.run(async () => {
      const commits = async (): Promise<number> => Number((await DBModel.execute("SHOW SESSION STATUS LIKE 'Com_commit'")).rows[0].Value);
      const before = await commits();
      expect((await DBModel.execute(`DELETE FROM ${TABLES.accts} WHERE email = ? RETURNING email`, ['c'])).rows).toEqual([{ email: 'c' }]);
      expect(await commits() - before).toBe(1);
    });
  });
});
