/**
 * What generated code meets on a real database: the values of its columns, its parameters, its failures, and
 * the statements that share one connection. SQLite runs in process, PostgreSQL and MySQL on the test servers.
 */
import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { DBModel, Middleware, TransactionClosedError, closeAllPools, column, model, sqlFailureOf as sqlFailureOfRoot } from '../../src';
import { pgUnnestArray } from '../../src/drivers/pg-array-param';
import { mysqlConfig, pgConfig } from '../helpers/setup';
import {
  AsyncSqlRuntime, PooledAsyncContext, SqlRuntime, configurePgDeboxTypeParsers, contextForDriver, executeAsync,
  stringListField, intListField, floatListField, boolListField, optIntList, LimitExceededError, mapSqliteError, mysqlConnectionPool, mysqlDeboxPoolOptions, numericTextField, optIntBool, optNumericText, boolField, intBoolField,
  pgConnectionPool, sqlFailureOf, stringField, transaction, withTransactionAsync,
} from '../../src/scp';
import { mysqlInsertJson, mysqlUpdateManyJson } from '../../src/scp/makesql';

const step = { node: 'n0', path: 'result' };
/** Unique per run: other sessions share the databases. */
const T = `ts_gen_${process.pid}`;

let pgPool: pg.Pool;
let myPool: mysql.Pool;
let pgCtx: PooledAsyncContext;
let myCtx: PooledAsyncContext;
let onPg: AsyncSqlRuntime;
let onMysql: AsyncSqlRuntime;

/** Generated code writes inside a transaction: one of its own for each write here. */
const inTx = <R>(rt: AsyncSqlRuntime, write: () => Promise<R>): Promise<R> => transaction(rt === onPg ? pgCtx : myCtx, write, {}, rt.dialect);

beforeAll(async () => {
  configurePgDeboxTypeParsers(pg.types);
  const { host, port, database, user, password } = pgConfig;
  pgPool = new pg.Pool({ host, port, database, user, password, max: 3 });
  myPool = mysql.createPool({ host: mysqlConfig.host, port: mysqlConfig.port, database: mysqlConfig.database, user: mysqlConfig.user, password: mysqlConfig.password, allowPublicKeyRetrieval: true, connectionLimit: 3, ...mysqlDeboxPoolOptions });
  pgCtx = new PooledAsyncContext(pgConnectionPool(pgPool));
  myCtx = new PooledAsyncContext(mysqlConnectionPool(myPool));
  onPg = new AsyncSqlRuntime({ execAsync: pgCtx, dialect: 'postgres' });
  onMysql = new AsyncSqlRuntime({ execAsync: myCtx, dialect: 'mysql' });
  const query: ((sql: string) => Promise<unknown>)[] = [(sql) => pgPool.query(sql), (sql) => myPool.query(sql)];
  for (const run of query) {
    await run(`CREATE TABLE ${T}_p (id INT PRIMARY KEY)`);
    await run(`CREATE TABLE ${T}_c (id INT PRIMARY KEY, email VARCHAR(64) NOT NULL UNIQUE, n INT CHECK (n > 0), p INT, FOREIGN KEY (p) REFERENCES ${T}_p (id))`);
  }
  await myPool.query(`CREATE TABLE ${T}_a (id INT AUTO_INCREMENT PRIMARY KEY, v VARCHAR(20))`);
});

afterAll(async () => {
  for (const t of ['_c', '_p', '_a', '_m', '_b']) {
    await pgPool?.query(`DROP TABLE IF EXISTS ${T}${t}`);
    await myPool?.query(`DROP TABLE IF EXISTS ${T}${t}`);
  }
  await pgPool?.end();
  await myPool?.end();
  await closeAllPools();
});

afterEach(() => DBModel.clearMiddlewares());

describe('values', () => {
  const JSON_TEXTS = ['{"a": 1, "b": [true, null, 1.0]}', 'null', '"s"', '[]', '"日本"'];

  it('postgres json / jsonb / interval: the text of the server', async () => {
    const prepared = new AsyncSqlRuntime({ execAsync: new PooledAsyncContext(pgConnectionPool(pgPool, { preparedStatements: true })), dialect: 'postgres' });
    const q = onPg.statement('SELECT ?::jsonb AS b, ?::json AS j');
    for (const text of JSON_TEXTS) {
      for (const rt of [onPg, prepared]) {
        const [row] = await rt.query(q, [text, text]);
        expect([stringField(step, row.b, 'b'), stringField(step, row.j, 'j')]).toEqual([text, text]);
      }
    }
    const [row] = await onPg.query(onPg.statement("SELECT interval '1 day 2 hours' AS d, interval '1 month' AS m"), []);
    expect(row).toEqual({ d: '1 day 02:00:00', m: '1 mon' });
  });

  it('mysql JSON: the text of the server, also in the rows a write returns', async () => {
    const q = onMysql.statement('SELECT CAST(? AS JSON) AS j');
    for (const text of JSON_TEXTS) expect(await onMysql.query(q, [text])).toEqual([{ j: text }]);
    await myPool.query(`CREATE TABLE IF NOT EXISTS ${T}_m (id INT PRIMARY KEY, j JSON)`);
    const insert = onMysql.statement(`INSERT INTO ${T}_m (id, j) VALUES (?, ?) RETURNING id, j /*scp:pk=id;ai=*/`, { write: true });
    expect(await inTx(onMysql, () => onMysql.query(insert, [1, '"s"']))).toEqual([{ id: 1n, j: '"s"' }]);
  });

  it('mysql: a batch write saves a boolean the driver writes as `true`, an integer in a BIT column, every digit of a decimal, and no text that is not a number', async () => {
    const T2 = `${T}_b`;
    const [WIDE, OTHER] = ['1'.repeat(50), '2'.repeat(60)];
    const columnTypes = { id: 'INTEGER', ok: 'BOOLEAN', d: 'DECIMAL(65,0)', f: 'DOUBLE', bits: 'INTEGER' };
    const insert = mysqlInsertJson({ tableName: T2, columns: ['id', 'ok', 'd', 'f', 'bits'], records: [], columnTypes }).sql;
    const update = mysqlUpdateManyJson({ tableName: T2, keyColumns: ['id'], updateColumns: ['ok', 'd', 'f', 'bits'], records: [], columnTypes }).sql;
    const saved = async (): Promise<unknown> => (await myPool.query(`SELECT ok, CAST(d AS CHAR) AS d, f, bits + 0 AS bits FROM ${T2} ORDER BY id`))[0];
    await myPool.query(`CREATE TABLE ${T2} (id INT PRIMARY KEY, ok BOOLEAN, d DECIMAL(65,0), f DOUBLE, bits BIT(8))`);
    await myPool.query(insert, [`[{"id":1,"ok":true,"d":"${WIDE}","f":0.1,"bits":5},{"id":2,"ok":null,"d":null,"f":null,"bits":null}]`]);
    expect(await saved()).toEqual([{ ok: 1n, d: WIDE, f: 0.1, bits: 5n }, { ok: null, d: null, f: null, bits: null }]);
    await myPool.query(update, [`[{"id":1,"ok":false,"d":"${OTHER}","f":1e-7,"bits":255},{"id":2,"ok":true,"d":"3","f":2,"bits":0}]`]);
    expect(await saved()).toEqual([{ ok: 0n, d: OTHER, f: 1e-7, bits: 255n }, { ok: 1n, d: '3', f: 2, bits: 0n }]);
    for (const [sql, id] of [[insert, 3], [update, 1]] as const)
      for (const text of ['true', 'abc', '', '12abc']) for (const col of ['ok', 'bits'])
        await expect(myPool.query(sql, [JSON.stringify([{ id, ok: null, d: null, f: null, bits: null, [col]: text }])]), `${col} ${text}`).rejects.toThrow('Invalid JSON value for CAST');
    expect(await saved()).toMatchObject([{ ok: 0n, bits: 255n }, { ok: 1n, bits: 0n }]);
  });

  it('postgres arrays: every element in the form of its declared type', async () => {
    const [row] = await onPg.query(onPg.statement(`SELECT '{9223372036854775807,2}'::int8[] AS i8, '{1,2}'::int4[] AS i4, '{500.00,1.5}'::numeric[] AS num,
      '{"2026-06-01 04:30:00.5"}'::timestamp[] AS ts, '{2026-06-01}'::date[] AS d, array['{"a": 1}'::jsonb] AS jb, '{1.1,2}'::float8[] AS f8,
      '{t,f}'::boolean[] AS b, '{a,"b,c"}'::text[] AS t, '{}'::numeric[] AS none`), []);
    expect(intListField(step, row.i8, 'i8')).toEqual([9223372036854775807n, 2n]);
    expect(intListField(step, row.i4, 'i4')).toEqual([1n, 2n]);
    expect(stringListField(step, row.num, 'num')).toEqual(['500.00', '1.5']);
    expect(stringListField(step, row.ts, 'ts')).toEqual(['2026-06-01 04:30:00.5']);
    expect(stringListField(step, row.d, 'd')).toEqual(['2026-06-01']);
    expect(stringListField(step, row.jb, 'jb')).toEqual(['{"a": 1}']);
    expect(floatListField(step, row.f8, 'f8')).toEqual([1.1, 2]);
    expect(boolListField(step, row.b, 'b')).toEqual([true, false]);
    expect(stringListField(step, row.t, 't')).toEqual(['a', 'b,c']);
    expect(stringListField(step, row.none, 'none')).toEqual([]);
  });

  // @verifies FR-204
  it('an array that is NULL: the reader of a nullable column gives null, the other fails', async () => {
    const [row] = await onPg.query(onPg.statement('SELECT NULL::int8[] AS a'), []);
    expect(optIntList(step, row.a, 'a')).toBeNull();
    expect(() => intListField(step, row.a, 'a')).toThrow(/TYPE_MISMATCH|null/);
  });

  it('booleans: a boolean of postgres, an integer of mysql and sqlite', async () => {
    const [p] = await onPg.query(onPg.statement('SELECT true AS v'), []);
    expect(boolField(step, p.v, 'v')).toBe(true);
    await myPool.query(`DROP TABLE IF EXISTS ${T}_m`);
    await myPool.query(`CREATE TABLE ${T}_m (id INT, b BOOLEAN)`);
    await inTx(onMysql, () => onMysql.run(onMysql.statement(`INSERT INTO ${T}_m VALUES (1, ?), (2, ?), (3, NULL), (4, 2)`, { write: true }), [true, false]));
    const rows = await onMysql.query(onMysql.statement(`SELECT b FROM ${T}_m ORDER BY id`), []);
    expect(rows.map((r) => optIntBool(step, r.b, 'b', rows, r))).toEqual([true, false, null, true]);
  });
});

describe('sqlite', () => {
  /** What a NUMERIC column gives for the text that was written, in every language. */
  const NUMERIC: readonly (readonly [written: string, read: string])[] = [
    ['12.50', '12.5'], ['28.00', '28'], ['500.00', '500'], ['-0.5', '-0.5'], ['-0.00', '0'], ['0.000001', '0.000001'], ['0.0000001', '1e-7'],
    ['9223372036854775807', '9223372036854775807'], ['9223372036854775808', '9223372036854776000'], ['100000000000000000000', '100000000000000000000'],
    ['1000000000000000000000', '1e+21'], ['1250000000000000000000000', '1.25e+24'], ['0.1234567890123456789', '0.12345678901234568'],
  ];

  @model('money')
  class Money extends DBModel {
    @column.number({ primaryKey: true }) id?: number;
    @column.decimal() amount?: string;
  }

  const open = () => {
    const db = new Database(':memory:');
    return { db, rt: new SqlRuntime({ exec: contextForDriver(db), dialect: 'sqlite' }) };
  };

  it('a decimal is the number as JavaScript writes it, the same as DBModel gives', async () => {
    const { db, rt } = open();
    db.exec('CREATE TABLE money (id INTEGER PRIMARY KEY, amount NUMERIC(30, 10))');
    const insert = rt.statement('INSERT INTO money (id, amount) VALUES (?, ?)', { write: true });
    db.transaction(() => NUMERIC.forEach(([written], i) => expect(rt.run(insert, [i, written])).toEqual({ changes: 1n, lastInsertRowid: BigInt(i) })))();
    const rows = rt.query(rt.statement('SELECT amount FROM money ORDER BY id'), []);
    expect(rows.map((r) => numericTextField(step, r.amount, 'amount', rows, r))).toEqual(NUMERIC.map(([, read]) => read));

    const Base = DBModel.createDBBase({ driver: 'sqlite', database: ':memory:' });
    Object.setPrototypeOf(Money, Base);
    await Base.execute('CREATE TABLE money (id INTEGER PRIMARY KEY, amount NUMERIC(30, 10))');
    for (const [i, [written]] of NUMERIC.entries()) await Base.execute('INSERT INTO money (id, amount) VALUES (?, ?)', [i, written]);
    const models = (await Money.find([], { order: 'id' })) as Money[];
    expect(models.map((m) => m.amount)).toEqual(NUMERIC.map(([, read]) => read));
    db.close();
  });

  it('a JSON column holding only a number is read as its text', () => {
    const { db, rt } = open();
    db.exec(`CREATE TABLE j (v JSON); INSERT INTO j VALUES ('1'), ('{"a": 1}'), (NULL)`);
    expect(rt.query(rt.statement('SELECT v FROM j'), []).map((r) => optNumericText(step, r.v, 'v'))).toEqual(['1', '{"a": 1}', null]);
    db.close();
  });

  it('a boolean parameter is stored and compared as 1 / 0', () => {
    const { db, rt } = open();
    db.exec('CREATE TABLE b (id INTEGER, v BOOLEAN)');
    db.transaction(() => rt.run(rt.statement('INSERT INTO b VALUES (1, ?), (2, ?)', { write: true }), [true, false]))();
    const rows = rt.query(rt.statement('SELECT id, v FROM b WHERE v = ?'), [false]);
    expect(rows.map((r) => [r.id, intBoolField(step, r.v, 'v')])).toEqual([[2n, false]]);
    db.close();
  });
});

describe('lists', () => {
  it('one key, a composite key, and an empty list of either', async () => {
    const one = 'SELECT v FROM (SELECT 1 AS v UNION ALL SELECT 2) t WHERE v = ANY(?::int[]) ORDER BY v';
    const pgOne = onPg.statement(one);
    expect(await onPg.query(pgOne, [[2n, 5n]])).toEqual([{ v: 2n }]);
    expect(await onPg.query(pgOne, [[]])).toEqual([]);
    const pair = onPg.statement("SELECT (e->>0)::int AS a, e->>1 AS b FROM json_array_elements(?::json) AS e");
    expect(await onPg.query(pair, [[[1n, 'x'], [2n, 'y']]])).toEqual([{ a: 1n, b: 'x' }, { a: 2n, b: 'y' }]);
    expect(await onPg.query(pair, [[]])).toEqual([]);
    const my = onMysql.statement("SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS (v BIGINT PATH '$')) t");
    expect(await onMysql.query(my, [[9007199254740993n, 2n]])).toEqual([{ v: 9007199254740993n }, { v: 2n }]);
    expect(await onMysql.query(my, [[]])).toEqual([]);
  });

  it('a list bound in several places is written once, and every place gets its own values', () => {
    const rt = new SqlRuntime({ exec: contextForDriver(new Database(':memory:')), dialect: 'sqlite' });
    let written = 0;
    const list = [{ get id() { written++; return 9007199254740993n; } }];
    const other = [{ id: 2n }];
    const [row] = rt.query(rt.statement('SELECT ? AS a, ? AS b, ? AS c, ? AS d, ? AS e, ? AS f'), [list, 'between', list, other, [{ id: 3n }], list]);
    const text = '[{"id":9007199254740993}]';
    expect(row).toEqual({ a: text, b: 'between', c: text, d: '[{"id":2}]', e: '[{"id":3}]', f: text });
    expect(written).toBe(1);
  });

  it('the text of a list keeps every digit of an integer, whatever else the list holds', () => {
    const rt = new SqlRuntime({ exec: contextForDriver(new Database(':memory:')), dialect: 'sqlite' });
    const [min, max] = [-(2n ** 63n), 2n ** 63n - 1n];
    const lists: [unknown[], string][] = [
      [[1n, -2n, 9007199254740993n], '[1,-2,9007199254740993]'],
      [[[1n, 9007199254740993n], [2n, 3n]], '[[1,9007199254740993],[2,3]]'],
      [[min, max], '[-9223372036854775808,9223372036854775807]'],
      [[[max + 1n, 1n], [min - 1n, 2n]], '[["9223372036854775808",1],["-9223372036854775809",2]]'],
      [['a"b', '日本'], '["a\\"b","日本"]'],
      [[[1n, 'a"b'], [null, 2n]], '[[1,"a\\"b"],[null,2]]'],
      [[1n, null, true, 1.5], '[1,null,true,1.5]'],
      [[{ id: 1n, name: 'a' }], '[{"id":1,"name":"a"}]'],
      [[], '[]'],
      [[[]], '[[]]'],
    ];
    for (const [list, text] of lists) expect(rt.query(rt.statement('SELECT ? AS v'), [list])).toEqual([{ v: text }]);
  });

  it('a list that is NULL holds no rows, also one typed by its column', async () => {
    const rows = onPg.statement(`SELECT v FROM UNNEST(${pgUnnestArray(undefined, `${T}_c`, 'email')}) AS u(v)`);
    expect(await onPg.query(rows, [null])).toEqual([]);
    expect(await onPg.query(rows, [['a', null]])).toEqual([{ v: 'a' }, { v: null }]);
  });

  it('an array cast left to the values is resolved on a prepared statement too', async () => {
    const q = onPg.statement(`SELECT id FROM ${T}_p WHERE id = ANY(?::@@PG_ARRAY_CAST@@)`);
    expect(await onPg.query(q, [[]])).toEqual([]);
    expect(await onPg.query(q, [[1n]])).toEqual([]);
  });
});

describe('what a prepared statement declares', () => {
  const three = 'SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3';
  const runtimes = (): [string, (sql: string, options?: object) => { query(params: unknown[]): unknown; where(params: unknown[], where: never): unknown }][] => {
    const db = new SqlRuntime({ exec: contextForDriver(new Database(':memory:')), dialect: 'sqlite' });
    return [['sqlite', db], ['postgres', onPg], ['mysql', onMysql]].map(([name, rt]) => [
      name as string,
      (sql, options) => {
        const runtime = rt as AsyncSqlRuntime;
        const statement = runtime.statement(sql, options);
        return { query: (params) => runtime.query(statement, params), where: (params, where) => runtime.queryWhere(statement, params, where) };
      },
    ]);
  };

  it('guard: more rows than the limit fail, as many do not', async () => {
    for (const [name, prepare] of runtimes()) {
      const guard = (limit: number) => ({ guard: { limit, model: 'posts', relation: 'comments' } });
      expect(await prepare(three, guard(3)).query([]), name).toHaveLength(3);
      const failure = await Promise.resolve().then(() => prepare(three, guard(2)).query([])).catch((e: unknown) => e);
      expect(failure, name).toBeInstanceOf(LimitExceededError);
      expect(failure, name).toMatchObject({ limit: 2, count: 3, model: 'posts', relation: 'comments' });
    }
  });

  it('queryWhere: only the predicates a call declares, with their values in order', async () => {
    for (const [name, prepare] of runtimes()) {
      const statement = prepare(`SELECT n FROM (${three}) t WHERE n > ?`);
      const frag = (sql: string, value: bigint | null) => ({ skipped: value === null, sql, params: [value] });
      const run = async (min: bigint | null, not: bigint | null) =>
        ((await statement.where([0n], { frags: [frag('n >= ?', min), frag('n <> ?', not)], lead: 'AND', tail: ' ORDER BY n DESC LIMIT ?', tailParams: [2n] } as never)) as { n: bigint }[]).map((r) => r.n);
      expect(await run(null, null), name).toEqual([3n, 2n]);
      expect(await run(3n, null), name).toEqual([3n]);
      expect(await run(1n, 3n), name).toEqual([2n, 1n]);
    }
  });
});

describe('failures', () => {
  const insert = `INSERT INTO ${T}_c (id, email, n, p) VALUES (?, ?, ?, ?)`;
  const CASES: readonly (readonly [what: string, params: unknown[], kind: string, constraint: string, pg: string, my: string])[] = [
    ['unique', [2, 'secret@example.com', 1, null], 'constraint_violation', 'unique', '23505', '1062'],
    ['foreign key', [3, 'b', 1, 99], 'foreign_key_violation', 'foreign_key', '23503', '1452'],
    ['not null', [4, null, 1, null], 'constraint_violation', 'not_null', '23502', '1048'],
    ['check', [5, 'c', -1, null], 'constraint_violation', 'check', '23514', '3819'],
  ];

  it('postgres and mysql: the driver\'s own error, told apart by sqlFailureOf', async () => {
    for (const [rt, code] of [[onPg, 4], [onMysql, 5]] as const) {
      const q = rt.statement(insert, { write: true });
      await inTx(rt, () => rt.run(q, [1, 'secret@example.com', 1, null]));
      for (const c of CASES) {
        const e: unknown = await inTx(rt, () => rt.run(q, c[1])).then(() => undefined, (x: unknown) => x);
        expect(e, c[0]).toBeInstanceOf(Error);
        const f = sqlFailureOf(e);
        expect(f, c[0]).toEqual({ kind: c[2], constraint: c[3], code: c[code], cause: e });
        expect(f!.cause).toBe(e);
        expect(sqlFailureOfRoot(e)).toEqual(f);
        // The failure a write plan throws says the same, and keeps the driver's error
        expect(mapSqliteError(e)).toMatchObject({ kind: c[2], policy: 'fail', sqliteCode: undefined, cause: e, message: (e as Error).message });
        expect(sqlFailureOf(mapSqliteError(e))).toEqual(f);
      }
      const syntax: unknown = await rt.query(rt.statement('SELEC 1'), []).catch((x: unknown) => x);
      expect(sqlFailureOf(syntax)).toEqual({ kind: 'driver_error', code: rt === onPg ? '42601' : '1064', cause: syntax });
    }
  });

  it('sqlite: the same kinds', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(`CREATE TABLE ${T}_p (id INT PRIMARY KEY); CREATE TABLE ${T}_c (id INT PRIMARY KEY, email TEXT NOT NULL UNIQUE, n INT CHECK (n > 0), p INT REFERENCES ${T}_p (id))`);
    const rt = new SqlRuntime({ exec: contextForDriver(db), dialect: 'sqlite' });
    const q = rt.statement(insert, { write: true });
    const write = (params: unknown[]) => db.transaction(() => rt.run(q, params))();
    write([1, 'secret@example.com', 1, null]);
    for (const [what, params, kind, constraint] of CASES) {
      let e: unknown;
      try { write(params); } catch (x) { e = x; }
      expect(sqlFailureOf(e), what).toMatchObject({ kind, constraint, cause: e });
    }
    db.close();
  });

  it('is undefined for anything the database did not answer', () => {
    expect([undefined, 'x', new Error('x'), Object.assign(new Error('x'), { code: 'EPIPE', errno: -32 })].map(sqlFailureOf)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('mysql: the SQL on a failure has placeholders, not the values', async () => {
    const e = (await inTx(onMysql, () => onMysql.run(onMysql.statement(insert, { write: true }), [9, 'secret@example.com', 1, null])).catch((x: unknown) => x)) as { sql: string };
    expect(e.sql).toBe(insert);

    const logged: unknown[][] = [];
    const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: (...args: unknown[]) => void logged.push(args) };
    const Base = DBModel.createDBBase(mysqlConfig, { logger });
    Base.use(class extends Middleware {});
    const v1 = (await Base.execute(insert, [9, 'secret@example.com', 1, null]).catch((x: unknown) => x)) as { sql: string };
    expect(v1.sql).toBe(insert);
    // The duplicate key is in the text the server wrote; nothing of ours adds the values
    expect(logged.map(([message, error]) => [message, (error as { sql: string }).sql])).toEqual([[`Write failed: ${insert}`, insert]]);
  });
});

describe('statements sharing the connection of a transaction', () => {
  it('mysql: none runs between the steps of a write that returns its rows', async () => {
    const insert = `INSERT INTO ${T}_a (v) VALUES (?) RETURNING id, v /*scp:pk=id;ai=id*/`;
    const plain = `INSERT INTO ${T}_a (v) VALUES (?)`;
    const Base = DBModel.createDBBase(mysqlConfig);
    /** Generated code, DBModel, and DBModel with a middleware (which runs on the driver of its own). */
    const ways: readonly (readonly [what: string, run: (sql: string, params: unknown[]) => Promise<unknown>, within: (body: () => Promise<void>) => Promise<void>])[] = [
      ['generated', (sql, params) => onMysql.query(onMysql.statement(sql, { write: true }), params), (body) => transaction(myCtx, body, {}, 'mysql')],
      ['DBModel', async (sql, params) => (await Base.execute(sql, params)).rows, (body) => Base.transaction(body)],
      ['middleware', async (sql, params) => (await Base.execute(sql, params)).rows, (body) => Base.transaction(body)],
    ];
    for (const [what, run, within] of ways) {
      if (what === 'middleware') Base.use(class extends Middleware {});
      await within(async () => {
        const [a, , c] = await Promise.all([run(insert, [`${what} a`]), run(plain, [`${what} b`]), run(insert, [`${what} c`]), run(plain, [`${what} d`])]);
        expect([a, c].map((rows) => (rows as { v: string }[])[0].v)).toEqual([`${what} a`, `${what} c`]);
      });
      // Written in the order they were issued
      const rows = await onMysql.query(onMysql.statement(`SELECT v FROM ${T}_a WHERE v LIKE ? ORDER BY id`), [`${what} %`]);
      expect(rows.map((r) => r.v)).toEqual(['a', 'b', 'c', 'd'].map((v) => `${what} ${v}`));
    }
  });

  it('a context kept from a transaction is rejected after it settled', async () => {
    for (const [ctx, dialect] of [[pgCtx, 'postgres'], [myCtx, 'mysql']] as const) {
      let kept: Parameters<Parameters<typeof withTransactionAsync>[1]>[0] | undefined;
      await withTransactionAsync(ctx, async (tx) => {
        kept = tx;
        expect(await executeAsync(tx, 'SELECT 1 AS v', [])).toHaveLength(1);
      }, {}, dialect);
      await expect(executeAsync(kept!, 'SELECT 1 AS v', [])).rejects.toBeInstanceOf(TransactionClosedError);
    }
  });
});
