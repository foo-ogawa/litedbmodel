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
