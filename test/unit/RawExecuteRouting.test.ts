/**
 * Raw `DBModel.execute()` routing (#332, #366) and re-sending (#366) are two judgments:
 *   - only a certainly read-only statement (`isReadOnlyStatement`) goes to the reader; everything else
 *     (INSERT/UPDATE/DELETE … RETURNING, data-modifying WITH, EXPLAIN ANALYZE of a write, SELECT … FOR
 *     UPDATE / FOR SHARE / LOCK IN SHARE MODE / INTO, DDL) goes to the writer and is never re-sent;
 *   - only a read-only statement that calls no function (`isResendableStatement`) is re-sent after a
 *     connection error: a function-calling SELECT (`COUNT(*)` included) goes to the reader, once.
 * v1 branch (pg / mysql fake pools on a real DBHandler) and SCP route (fake pools). No live DB.
 */

import { describe, it, expect, vi } from 'vitest';
import { DBModel } from '../../src/DBModel';
import { DBHandler } from '../../src/DBHandler';
import { PooledAsyncContext, type AsyncConnection, type AsyncConnectionPool } from '../../src/scp';
import { defaultRegistry } from '../helpers/registry';
import type { Logger } from '../../src/drivers/types';
import type { MysqlKeys } from '../../src/scp/makesql/mysql-returning';
import { listFormatter, tupleInPredicate } from '../../src/scp/makesql/json-array';
import { laidOut, LIST_MARK } from '../../src/scp/makesql/value-lists';
import { renderPlaceholders } from '../../src/scp/makesql/handler';
import { isResendableStatement } from '../../src/scp/raw';
import { inListPredicate } from '../../src/scp/makesql/json-array';
import { fakePgPool, fakeMysqlPool, sentSql } from '../helpers/fakePools';

const silentLogger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

const WRITES = [
  'INSERT INTO t (a) VALUES (1) RETURNING id',
  'UPDATE t SET a = 1 RETURNING id',
  'DELETE FROM t RETURNING id',
  'WITH x AS (UPDATE t SET a = 1 RETURNING *) SELECT * FROM x',
  'EXPLAIN ANALYZE DELETE FROM t',
  'SELECT id FROM t WHERE id = ? FOR UPDATE',
  'SELECT id FROM t WHERE id = ? FOR NO KEY UPDATE',
  'SELECT id FROM t WHERE id = ? FOR SHARE',
  'SELECT id FROM t WHERE id = ? FOR KEY SHARE',
  'SELECT id FROM t WHERE id = ? LOCK IN SHARE MODE',
  'SELECT id INTO @v FROM t WHERE id = ?',
  'SELECT * INTO new_t FROM t',
];
/** MySQL has no RETURNING: DBModel's write gives the connection what gives the keys of its rows beside the statement (`_execute`). */
const KEYS: MysqlKeys = { idColumn: 'id', before: null, after: null, anchorSql: '', counted: false, skipsDuplicate: false, duplicates: null };
const MYSQL_KEYS = new Map([
  ['INSERT INTO t (a) VALUES (1)', KEYS],
  ['UPDATE t SET a = 1 WHERE b = 2', { ...KEYS, idColumn: '', before: { sql: 'SELECT id FROM t WHERE b = 2', params: [], tail: ' FOR UPDATE' } }],
  ['DELETE FROM t WHERE b = 2', { ...KEYS, idColumn: '', before: { sql: 'SELECT id FROM t WHERE b = 2', params: [], tail: ' FOR UPDATE' }, counted: true }],
]);
const MYSQL_WRITES = [...MYSQL_KEYS.keys(), ...WRITES.filter((sql) => !/\breturning\b/i.test(sql))];
/** Read-only and calling no function: reader, re-sent once after a connection error. */
const READS = [
  'SELECT 1',
  'SELECT col FROM t WHERE id = ?',
  'SELECT a.x FROM t a JOIN u ON (a.id = u.id) WHERE a.id IN (?, ?) AND EXISTS (SELECT 1 FROM v WHERE v.id = a.id)',
  'WITH x AS (SELECT 1 AS a) SELECT * FROM x',
  'EXPLAIN SELECT 1',
  'SELECT 1 /* c */',
  'SELECT 1 -- c',
  'SELECT 1 # c',
  'SELECT col FROM t -- it\'s f(1); DELETE FROM t',
  'SELECT col FROM t WHERE id IN /* f(1) */ (?, ?);  -- c',
];
/** Read-only but calling a function: reader, never re-sent. */
const FUNCTION_READS = [
  'SELECT COUNT(*) FROM t',
  'SELECT coalesce(x, 0) FROM t',
  'SELECT unnest(?::int[])',
  'SELECT charge(?) AS id',
  'SELECT nextval(\'s\')',
  'SELECT billing.charge(?)',
  'SELECT "Charge"(?)',
  'SELECT `charge`(?)',
  'SELECT * FROM t WHERE id IN (SELECT max(id) FROM t)',
  'SELECT charge/* c */(?)',
  "SELECT '/*', charge(1), '*/'",
  "SELECT 'a\\' -- ', charge(1)",
  'SELECT $$ -- $$, charge(1)',
  'SELECT 1--charge(1)',
  'SELECT 1 -- c\r, charge(1)',
  'SELECT 1 -- x\r/*\n, charge(1) -- */',
  'SELECT a FROM t -- x\r /*\n WHERE charge(a) = 1 -- */',
  'SELECT 1 /* a /* b */ x -- */ , charge(1)',
  'SELECT charge(1) # c',
];
/** The text does not make certain that it only reads and calls no function: reader, never re-sent. */
const UNCERTAIN_READS = [
  'SELECT 1 /*! c */',
  'SELECT 1 /*!50000 , 2 */',
  'SELECT 1; SELECT 2',
  'SELECT 日本語名(1)',
  "SELECT 'f' (1)",
];

function connectionError(): Error {
  return Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' });
}

// @verifies SQL-3-01, SQL-3-02, RAW-2-1
describe.each([
  { name: 'postgres', driver: 'postgres' as const, port: 5432, fakePool: fakePgPool, ok: { rows: [], rowCount: 0 }, writes: WRITES },
  { name: 'mysql', driver: 'mysql' as const, port: 3306, fakePool: fakeMysqlPool, ok: [[], null], writes: MYSQL_WRITES },
])('DBModel.execute routing on the v1 branch ($name)', ({ driver, port, fakePool, ok, writes }) => {
  /** Each pool fails its first statement with a connection error and answers every later one. */
  function makeModel() {
    const config = { host: `raw-routing-${driver}-reader`, port, database: 'raw_routing', user: 'test', password: 'test', driver };
    const handler = new DBHandler(config, {
      writerConfig: { ...config, host: `raw-routing-${driver}-writer` },
      logger: silentLogger,
    });
    const reader = vi.fn().mockRejectedValueOnce(connectionError()).mockResolvedValue(ok);
    const writer = vi.fn().mockRejectedValueOnce(connectionError()).mockResolvedValue(ok);
    Object.assign(handler.getDriver(), { pool: fakePool(reader), writerPool: fakePool(writer) });
    class RawModel extends DBModel {
      protected static getHandler() { return handler; }
    }
    // No DBConfig on this model ⇒ no SCP runtime ⇒ the v1 branch runs.
    expect((RawModel as unknown as { _getScpRuntime(): unknown })._getScpRuntime()).toBeNull();
    return { RawModel, reader, writer };
  }

  // #region spec-SQL-3
  it.each(writes)('[SQL-3] sends %s to the writer once, never to the reader, and does not re-send it', async (sql) => {
    const { RawModel, reader, writer } = makeModel();
    const keys = MYSQL_KEYS.get(sql);
    await expect(keys === undefined ? RawModel.execute(sql) : RawModel._execute(sql, [], keys)).rejects.toThrow('Connection terminated unexpectedly');
    expect(reader).not.toHaveBeenCalled();
    expect(writer).toHaveBeenCalledTimes(1);
  });

  it.each(READS)('[SQL-3] sends %s to the reader and re-sends it once on a probed connection after a connection error', async (sql) => {
    const { RawModel, reader, writer } = makeModel();
    await RawModel.execute(sql);
    expect(sentSql(reader).map((s) => s.replace(/\$\d+/g, '?'))).toEqual([sql, 'SELECT 1', sql]);
    expect(writer).not.toHaveBeenCalled();
  });

  it.each([...FUNCTION_READS, ...UNCERTAIN_READS])('[SQL-3] sends %s to the reader once and does not re-send it', async (sql) => {
    const { RawModel, reader, writer } = makeModel();
    await expect(RawModel.execute(sql)).rejects.toThrow('Connection terminated unexpectedly');
    expect(reader).toHaveBeenCalledTimes(1);
    expect(writer).not.toHaveBeenCalled();
  });
  // #endregion
});

// @verifies SQL-3-02
describe('DBModel.execute routing on the SCP route', () => {
  function makePool() {
    const log: string[] = [];
    const conn: AsyncConnection = {
      async execute(sql) { log.push(sql); return []; },
      async run(sql) { log.push(sql); return { changes: 0, lastInsertRowid: 0 }; },
    };
    const pool: AsyncConnectionPool = { async acquire() { return conn; }, async release() {} };
    return { pool, log };
  }

  function makeModel() {
    const reader = makePool();
    const writer = makePool();
    const registry = defaultRegistry({ reader: reader.pool, writer: writer.pool });
    const ctx = new PooledAsyncContext({ registry });
    class ScpModel extends DBModel {
      protected static _getScpRuntime() {
        return { ctx, dialect: 'postgres', close: async () => {} } as never;
      }
    }
    return { ScpModel, reader: reader.log, writer: writer.log };
  }

  it.each(WRITES)('[SQL-3] sends %s to the writer, never to the reader', async (sql) => {
    const { ScpModel, reader, writer } = makeModel();
    await ScpModel.execute(sql);
    expect(reader).toEqual([]);
    expect(writer).toHaveLength(1);
  });

  it.each([...READS, ...FUNCTION_READS])('[SQL-3] sends %s to the reader', async (sql) => {
    const { ScpModel, reader, writer } = makeModel();
    await ScpModel.execute(sql);
    expect(reader).toHaveLength(1);
    expect(writer).toEqual([]);
  });
});

// @verifies SQL-3-01
describe('a read with a list of one parameter as the library writes it', () => {
  const TYPES = ['BIGINT', 'TEXT', 'TIMESTAMP', 'BOOLEAN', 'DOUBLE', 'UUID'];
  const COLUMNS = TYPES.map((_, i) => `k${i}`);

  it.each(['postgres', 'mysql', 'sqlite'] as const)('may be re-sent (%s)', (dialect) => {
    const list = listFormatter(dialect, 't', { a: 'TEXT' }).member!('a', ['x'])!.sql;
    const predicates = [
      list,
      listFormatter(dialect, 't', { a: 'TEXT' }).member!('a', ['x'], undefined, true)!.sql,
      tupleInPredicate(dialect, 't', COLUMNS, TYPES),
      tupleInPredicate(dialect, 'text', COLUMNS, TYPES), // a table named as a built-in type
      tupleInPredicate(dialect, 't', COLUMNS, TYPES, true), // the table of a QUERY
    ];
    for (const predicate of predicates) {
      const sql = renderPlaceholders(`SELECT * FROM t WHERE ${predicate}`, dialect);
      expect(isResendableStatement(sql), sql).toBe(true);
    }
  });

  it('may be re-sent with a list of texts or times, in it or not (mysql)', () => {
    for (const column of ['due', 'n.due']) {
      for (const type of ['text', 'timestamp', 'TEXT']) {
        for (const not of [false, true]) for (const given of ['number', 'text'] as const) expect(isResendableStatement(laidOut(`${LIST_MARK}SELECT * FROM n WHERE ${inListPredicate('mysql', column, type, not, given)}`, Array.from({ length: 6 }, () => ['1.5', '2'])).sql)).toBe(true);
      }
    }
    expect(isResendableStatement(`SELECT * FROM n WHERE ${inListPredicate('mysql', 'f(due)', 'text')}`)).toBe(false);
    const { member } = listFormatter('mysql', 'n', { code: 'TEXT', due: 'DATE', price: 'DECIMAL' });
    for (const column of ['code', 'price', 'other']) for (const not of [false, true]) {
      // A value of its own for each, and the exact comparison beside them.
      const { sql, params } = member!(column, ['1.5', '12345678901234567'], undefined, not)!;
      expect(params).toHaveLength(4);
      expect(isResendableStatement(`SELECT * FROM n WHERE (${sql} OR id = ?)`)).toBe(true);
    }
    const { member: member1, tuples } = listFormatter('mysql', 'n', { at: 'TIMESTAMP', price: 'DECIMAL', id: 'BIGINT' });
    for (const not of [false, true]) {
      const { sql, params } = member1!('at', ['2026-01-02 03:04:05+09:00', '2026-01-02'], undefined, not)!;
      expect([sql.split('CAST(').length, params.length, isResendableStatement(`SELECT * FROM n WHERE ${sql}`)]).toEqual([2, 2, true]);
    }
    const pairs = tuples!(['n.price', 'id'], [['1.5', 1n], ['2', 2n]])!;
    expect([pairs.params.length, isResendableStatement(`SELECT * FROM n WHERE ${pairs.sql}`)]).toEqual([8, true]);
  });
});
