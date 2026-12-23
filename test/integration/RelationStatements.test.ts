/**
 * The statements a relation batch compiles to, run on SQLite, PostgreSQL and MySQL: the columns a per-parent
 * limit returns, and an empty key set whose column type is not declared.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Database from 'better-sqlite3';
import mysql from 'mysql2/promise';
import pg from 'pg';
import { mysqlConfig, pgConfig } from '../helpers/setup';
import {
  AsyncSqlRuntime, PooledAsyncContext, SqlRuntime, compileRelationOp, configurePgDeboxTypeParsers, contextForDriver,
  mysqlConnectionPool, mysqlDeboxPoolOptions, pgConnectionPool, type RelationDecl,
} from '../../src/scp';
import { tupleInPredicate } from '../../src/scp/makesql/json-array';
import { orderByColumns, selectedColumns } from '../../src/scp/makesql/stored-text';
import { compileWriteNode } from '../../src/scp/makesql/tx';

type Row = Record<string, unknown>;
type Dialect = 'sqlite' | 'postgres' | 'mysql';
/** Unique per run: other sessions share the databases. */
const T = `ts_rel_${process.pid}`;
const TYPES: Record<string, string> = { tenant: 'INTEGER', post: 'INTEGER', body: 'TEXT', id: 'INTEGER' };

const query: Partial<Record<Dialect, (sql: string, params: unknown[]) => Promise<Row[]>>> = {};
let pgPool: pg.Pool;
let myPool: mysql.Pool;

beforeAll(async () => {
  configurePgDeboxTypeParsers(pg.types);
  const { host, port, database, user, password } = pgConfig;
  pgPool = new pg.Pool({ host, port, database, user, password, max: 2 });
  myPool = mysql.createPool({ host: mysqlConfig.host, port: mysqlConfig.port, database: mysqlConfig.database, user: mysqlConfig.user, password: mysqlConfig.password, allowPublicKeyRetrieval: true, connectionLimit: 2, ...mysqlDeboxPoolOptions });
  const sqlite = new SqlRuntime({ exec: contextForDriver(new Database(':memory:')), dialect: 'sqlite' });
  const onPg = new AsyncSqlRuntime({ execAsync: new PooledAsyncContext(pgConnectionPool(pgPool)), dialect: 'postgres' });
  const onMysql = new AsyncSqlRuntime({ execAsync: new PooledAsyncContext(mysqlConnectionPool(myPool)), dialect: 'mysql' });
  query.sqlite = async (sql, params) => sqlite.query(sqlite.statement(sql), params);
  query.postgres = (sql, params) => onPg.query(onPg.statement(sql), params);
  query.mysql = (sql, params) => onMysql.query(onMysql.statement(sql), params);
  const ddl = `CREATE TABLE ${T} (secret VARCHAR(20), id INTEGER PRIMARY KEY, tenant INTEGER, post INTEGER, body VARCHAR(20), at TIMESTAMP NULL)`;
  const rows = `INSERT INTO ${T} (id, tenant, post, body, secret) VALUES (1, 1, 10, 'a', 'x'), (2, 1, 10, 'b', 'x'), (3, 1, 10, 'c', 'x'), (4, 2, 10, 'd', 'x'), (5, 1, 11, 'e', 'x')`;
  for (const run of [(sql: string) => Promise.resolve(sqlite.run(sqlite.statement(sql, { write: true }), [])), (sql: string) => pgPool.query(sql), (sql: string) => myPool.query(sql)]) {
    await run(ddl);
    await run(rows);
  }
  await pgPool.query(`CREATE TABLE ${T}_k (i INT, b BIGINT, n NUMERIC, u UUID, t TEXT, d TIMESTAMPTZ, key0 INT)`);
  await pgPool.query(`INSERT INTO ${T}_k VALUES (1, 2, 1.5, '6ba7b810-9dad-11d1-80b4-00c04fd430c8', 'x', '2026-06-01 00:00:00+00', 7)`);
});

afterAll(async () => {
  await pgPool?.query(`DROP TABLE IF EXISTS ${T}, ${T}_k`);
  await myPool?.query(`DROP TABLE IF EXISTS ${T}`);
  await pgPool?.end();
  await myPool?.end();
});

describe('a relation with a per-parent limit', () => {
  const single = { parentKey: 'id', targetKey: 'post' } as const;
  const composite = { parentKeys: ['tenant', 'id'], targetKeys: ['tenant', 'post'] } as const;
  const batch = async (dialect: Dialect, over: Partial<RelationDecl>, keys: unknown[]): Promise<{ sql: string; rows: Row[] }> => {
    const op = compileRelationOp({ name: 'comments', kind: 'hasMany', targetTable: T, select: ['tenant', 'post', 'id', 'body'], order: 'id ASC', limit: 2, dialect, ...over }, (_table, column) => TYPES[column]);
    const rows = await query[dialect]!(op.sql, [keys, ...(op.conditionParams ?? [])]);
    return { sql: op.sql, rows: rows.sort((a, b) => Number(a.id) - Number(b.id)) };
  };

  for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
    it(`${dialect}: returns the declared columns in their order, and nothing else`, async () => {
      const one = await batch(dialect, single, [10n, 11n]);
      expect(one.sql).not.toMatch(/SELECT \*|\.\*/);
      expect(one.rows).toEqual([1, 2, 5].map((id) => ({ tenant: 1n, post: id === 5 ? 11n : 10n, id: BigInt(id), body: 'abcde'[id - 1] })));
      expect(Object.keys(one.rows[0])).toEqual(['tenant', 'post', 'id', 'body']);
      const two = await batch(dialect, composite, [[1n, 10n], [2n, 10n]]);
      expect(two.rows.map((r) => [r.tenant, r.id, r.body])).toEqual([[1n, 1n, 'a'], [1n, 2n, 'b'], [2n, 4n, 'd']]);
      expect(Object.keys(two.rows[0])).toEqual(['tenant', 'post', 'id', 'body']);
    });

    it(`${dialect}: orders by a column it does not return, and keeps the key the rows are grouped by`, async () => {
      const { rows } = await batch(dialect, { ...single, select: ['id'], order: 'body DESC' }, [10n]);
      expect(rows).toEqual([{ id: 3n, post: 10n }, { id: 4n, post: 10n }]);
    });
  }
});

describe('postgres: a key set whose column type is not declared', () => {
  const KEYS: Record<string, unknown> = { i: 1, b: 2n, n: 1.5, u: '6ba7b810-9dad-11d1-80b4-00c04fd430c8', t: 'x', d: '2026-06-01 00:00:00+00' };
  const limited = (column: string) => compileRelationOp({ name: 'r', kind: 'hasMany', targetTable: `${T}_k`, select: [column], targetKey: column, parentKey: 'x', order: column, limit: 1, dialect: 'postgres' }).sql;

  it('an empty one selects nothing, and one with values its rows', async () => {
    for (const [column, key] of Object.entries(KEYS)) {
      const tuple = `SELECT i FROM ${T}_k WHERE ${tupleInPredicate('postgres', `${T}_k`, [column, 'key0'])}`;
      expect(await query.postgres!(limited(column), [[]]), column).toEqual([]);
      expect(await query.postgres!(tuple, [[], []]), column).toEqual([]);
      expect(await query.postgres!(limited(column), [[key]]), column).toHaveLength(1);
      expect(await query.postgres!(tuple, [[key], [7]]), column).toHaveLength(1);
      expect(await query.postgres!(tuple, [[key], [8]]), column).toEqual([]);
    }
  });
});

describe('postgres: a key set is cast to the declared type of the column it is compared with', () => {
  const U = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
  const COLUMNS: Record<string, { type: string; key: unknown; cast: string }> = {
    i: { type: 'INTEGER', key: 1n, cast: 'bigint' },
    b: { type: 'BIGINT', key: 2n, cast: 'bigint' },
    n: { type: 'NUMERIC', key: '1.5', cast: 'numeric' },
    u: { type: 'UUID', key: U, cast: 'uuid' },
    t: { type: 'TEXT', key: 'x', cast: 'text' },
    d: { type: 'TIMESTAMPTZ', key: '2026-06-01 00:00:00+00', cast: 'timestamp' },
  };
  const typeOf = (_table: string, column: string): string => COLUMNS[column].type;
  const relation = (over: Partial<RelationDecl>): string => {
    const { sql } = compileRelationOp({ name: 'r', kind: 'hasMany', targetTable: `${T}_k`, select: ['i'], order: 'i', dialect: 'postgres', ...over }, typeOf);
    expect(sql).not.toContain('@@');
    return sql;
  };
  /** The relation finds the row by its key, and nothing by no key. */
  const finds = async (sql: string, key: unknown, what: string): Promise<void> => {
    expect(await query.postgres!(sql, [[key]]), what).toMatchObject([{ i: 1n }]);
    expect(await query.postgres!(sql, [[]]), what).toEqual([]);
  };

  it('one column, with and without a limit', async () => {
    for (const [column, { key, cast }] of Object.entries(COLUMNS)) {
      for (const limit of [undefined, 1]) {
        const sql = relation({ parentKey: 'x', targetKey: column, limit });
        if (column !== 'd') expect(sql).toContain(`?::${cast}[]`);
        await finds(sql, key, `${column}, limit ${limit}`);
      }
    }
  });

  it('several columns of different types, with and without a limit', async () => {
    for (const targetKeys of [['u', 'i'], ['n', 't'], ['t', 'u', 'n'], ['d', 'b']]) {
      for (const limit of [undefined, 1]) {
        const sql = relation({ parentKeys: targetKeys, targetKeys, limit });
        await finds(sql, targetKeys.map((c) => COLUMNS[c].key), `${targetKeys.join()}, limit ${limit}`);
      }
      const values = targetKeys.map((c) => COLUMNS[c]);
      const tuple = `SELECT i FROM ${T}_k WHERE ${tupleInPredicate('postgres', `${T}_k`, targetKeys, values.map((v) => v.type))}`;
      expect(await query.postgres!(tuple, values.map((v) => [v.key]))).toEqual([{ i: 1n }]);
      expect(await query.postgres!(tuple, values.map(() => []))).toEqual([]);
    }
  });

  it('a parent whose key has another type than the child', async () => {
    await pgPool.query(`CREATE TABLE ${T}_x (i INT, u TEXT, t UUID, n BIGINT, b NUMERIC)`);
    try {
      await pgPool.query(`INSERT INTO ${T}_x VALUES (1, '${U}', '${U}', 7, 2)`);
      const childTypes: Record<string, string> = { i: 'INTEGER', u: 'TEXT', t: 'UUID', n: 'BIGINT', b: 'NUMERIC' };
      const child = (over: Partial<RelationDecl>): string =>
        compileRelationOp({ name: 'r', kind: 'hasMany', targetTable: `${T}_x`, select: ['i'], dialect: 'postgres', ...over }, (_table, column) => childTypes[column]).sql;
      // Each key is what the parent's own column reads as.
      await finds(child({ parentKey: 'u', targetKey: 'u' }), U, 'uuid to text');
      await finds(child({ parentKey: 't', targetKey: 't' }), U, 'text to uuid');
      await finds(child({ parentKey: 'n', targetKey: 'n' }), '7', 'numeric to bigint');
      await finds(child({ parentKey: 'b', targetKey: 'b' }), 2n, 'bigint to numeric');
      await finds(child({ parentKeys: ['u', 'b'], targetKeys: ['u', 'b'] }), [U, 2n], 'uuid and bigint to text and numeric');
    } finally {
      await pgPool.query(`DROP TABLE ${T}_x`);
    }
  });

  it('the columns of a batch write', async () => {
    const write = async (component: string, ports: Record<string, unknown>, values: unknown[]): Promise<Row[]> => {
      const { sql } = compileWriteNode({ id: 'w', component, ports: { table: `${T}_k`, batch: 'true', returning: 'i, n, u, t', ...ports } } as never, 'postgres', typeOf);
      return query.postgres!(sql, values);
    };
    const other = '7ba7b810-9dad-11d1-80b4-00c04fd430c8';
    const rows = [{ i: 11n, n: '0.10', u: U, t: 'a' }, { i: 12n, n: null, u: null, t: 'b' }];
    const ref = (name: string) => ({ ref: [name] });
    try {
      expect(await write('Insert', { 'values.i': ref('i'), 'values.n': ref('n'), 'values.t': ref('t'), 'values.u': ref('u') }, [[11n, 12n], ['0.10', null], ['a', 'b'], [U, null]])).toEqual(rows);
      expect(await write('Update', { 'key.n': ref('n'), 'key.u': ref('u'), 'set.t': ref('t') }, [['0.1', '9'], [U, other], ['c', 'd']])).toEqual([{ ...rows[0], t: 'c' }]);
    } finally {
      await pgPool.query(`DELETE FROM ${T}_k WHERE i > 10`);
    }
  });
});

describe('sqlite: a date column is selected without a declared type', () => {
  const types: Record<string, string> = { id: 'INTEGER', post: 'INTEGER', tenant: 'INTEGER', at: 'TIMESTAMP', body: 'TEXT' };
  const SELECT = ['id', 'at', 'body'];
  const keys = { single: { parentKey: 'id', targetKey: 'post' }, composite: { parentKeys: ['tenant', 'id'], targetKeys: ['tenant', 'post'] } };
  const declared = `CREATE TABLE d (id INTEGER PRIMARY KEY, tenant INTEGER, post INTEGER, at TIMESTAMP, body TEXT)`;
  const relation = (over: Partial<RelationDecl>): string =>
    compileRelationOp({ name: 'r', kind: 'hasMany', targetTable: 'd', select: SELECT, dialect: 'sqlite', ...over }, (_table, column) => types[column]).sql;

  it('gives the stored text, in the order of the column', () => {
    const db = new Database(':memory:');
    db.exec(declared);
    db.exec(`INSERT INTO d VALUES (1, 1, 10, '2026-06-02T00:00:00.5Z', 'b'), (2, 1, 10, '2026-06-01', 'a')`);
    for (const key of [keys.single, keys.composite]) {
      for (const limit of [undefined, 5]) {
        const statement = db.prepare(relation({ ...key, order: 'at DESC', limit }));
        expect(statement.columns().find((c) => c.name === 'at')?.type, 'the driver must see no type to convert by').toBeNull();
        const rows = statement.all(JSON.stringify([key === keys.single ? 10 : [1, 10]])) as Row[];
        expect(rows.map((r) => [r.id, r.at])).toEqual([[1, '2026-06-02T00:00:00.5Z'], [2, '2026-06-01']]);
      }
    }
  });

  it('an index on the column still serves the order', () => {
    const db = new Database(':memory:');
    db.exec(`${declared}; CREATE INDEX d_at ON d (at)`);
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT ${selectedColumns('sqlite', 'd', SELECT, (_t, c) => types[c]).join(', ')} FROM d ORDER BY ${orderByColumns('sqlite', 'd', SELECT, 'at DESC', (_t, c) => types[c])}`).all() as { detail: string }[];
    expect(plan.map((p) => p.detail)).toEqual(['SCAN d USING INDEX d_at']);
  });

  it('only the names of the date columns are qualified', () => {
    const order = (text: string) => orderByColumns('sqlite', 'd', SELECT, text, (_t, c) => types[c]);
    expect(order(`at DESC, id`)).toBe('d.at DESC, id');
    expect(order(`COALESCE(at, 'at'), "at", d.at, at (1)`)).toBe(`COALESCE(d.at, 'at'), "at", d.at, at (1)`);
    expect(order('(SELECT max(at) FROM d)')).toBe('(SELECT max(at) FROM d)');
    expect(orderByColumns('postgres', 'd', SELECT, 'at', (_t, c) => types[c])).toBe('at');
  });
});
