/**
 * makeSQL statement assembly + real better-sqlite3 execution (native path).
 *
 * Proves the makeSQL model: litedbmodel compiles a query to a `makeSQL` statement
 * (byte-tuned SQL text + deferred params), assembles it (drop-on-skip, splice nested makeSQL),
 * renders placeholders, and runs it on a REAL driver — the NATIVE execution model every language
 * runtime uses (#12). We:
 *
 *   1. compile a SELECT + WHERE, assemble + render + execute on real better-sqlite3, and assert
 *      the rows match a direct query (result parity);
 *   2. exercise nested-`makeSQL` subquery params (splice) and `skip` (drop) end-to-end.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- driver seams need casts */
import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Database from 'better-sqlite3';
import {
  compileSelect,
  compileWhere,
  compileInsertMany,
  assembleMakeSQL,
  nestedMakeSQL,
  renderPlaceholders,
  type MakeSQL,
} from '../../src/scp/makesql';
import { DBModel, closeAllPools, column, model, type ColumnsOf } from '../../src';
import { mysqlConfig, pgConfig } from '../helpers/setup';

let db: Database.Database;

beforeAll(() => {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, status TEXT);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, total INTEGER);
    INSERT INTO users (id, name, status) VALUES (1, 'alice', 'active'), (2, 'bob', 'inactive'), (3, 'carol', 'active');
    INSERT INTO orders (id, user_id, total) VALUES (10, 1, 100), (11, 1, 50), (12, 3, 200);
  `);
});
afterAll(async () => {
  db.close();
  await closeAllPools();
});

/** The sync better-sqlite3 executor seam. */
function sqliteExec(sql: string, params: unknown[]): Record<string, unknown>[] {
  return db.prepare(sql).all(...(params as any[])) as Record<string, unknown>[];
}

/** Assemble a compiled makeSQL statement → render placeholders → run on SQLite (the native path). */
function runNative(node: MakeSQL): Record<string, unknown>[] {
  const asm = assembleMakeSQL(node);
  return sqliteExec(renderPlaceholders(asm.sql, 'sqlite'), asm.params);
}

// @verifies SEC-1, COND-2, COND-6
describe('makeSQL statement assembles + executes on SQLite', () => {
  it('SELECT + WHERE assembles, executes — rows match a direct query', () => {
    const node = compileSelect({
      dialect: 'sqlite',
      tableName: 'users',
      conditions: { status: 'active' },
      order: 'id ASC',
    });
    const rows = runNative(node);
    expect(rows.map((r) => r.name)).toEqual(['alice', 'carol']);
  });

  it('nested-makeSQL subquery param splices its SQL + params inline', () => {
    // Outer: SELECT * FROM users WHERE id IN (<subquery>) — the subquery is a NESTED
    // makeSQL in a param slot (the ONLY recursion). No IR "kind" for subqueries.
    const sub: MakeSQL = { sql: 'SELECT user_id FROM orders WHERE total >= ?', params: [100] };
    const outer: MakeSQL = { sql: 'SELECT * FROM users WHERE id IN (?) ORDER BY id ASC', params: [nestedMakeSQL(sub)] };

    const asm = assembleMakeSQL(outer);
    expect(asm.sql).toBe('SELECT * FROM users WHERE id IN (SELECT user_id FROM orders WHERE total >= ?) ORDER BY id ASC');
    expect(asm.params).toEqual([100]);

    const rows = runNative(outer);
    expect(rows.map((r) => r.name)).toEqual(['alice', 'carol']); // users with an order >= 100
  });

  // #345: only a nestedMakeSQL-marked node splices. A param of the same SHAPE is a bound value — a
  // request JSON value ({"sql":"…","params":[]}) must never become statement text.
  it('an unmarked { sql, params } param is a bound value, not spliced (#345)', () => {
    const forged = JSON.parse('{"sql":"(SELECT 1)","params":[]}');
    const asm = assembleMakeSQL({ sql: 'SELECT * FROM users WHERE id = ?', params: [forged] });
    expect(asm.sql).toBe('SELECT * FROM users WHERE id = ?');
    expect(asm.params).toEqual([forged]);
  });

  // #345 on the statement a one-record write compiles to: each value of the record is its own param.
  for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
    it(`[${dialect}] compileInsertMany binds a record value shaped like { sql, params }, not spliced (#345)`, () => {
      const forged = JSON.parse('{"sql":"(SELECT 1)","params":[]}');
      const records = [{ id: 1, qty: forged }];
      const [statement] = compileInsertMany(dialect, { tableName: 'users', records, rawRecords: records, one: true });
      const asm = assembleMakeSQL(statement);
      expect(asm.sql).not.toContain('SELECT 1');
      expect(asm.params).toEqual([1, forged]);
    });
  }

  // #345 on the write an application makes: the value of a create() is data, on every database.
  for (const [dialect, config, ddl] of [
    ['sqlite', { driver: 'sqlite' as const, database: ':memory:' }, 'id INTEGER PRIMARY KEY, owner INTEGER, qty TEXT'],
    ['postgres', pgConfig, 'id SERIAL PRIMARY KEY, owner INTEGER, qty JSONB'],
    ['mysql', mysqlConfig, 'id INT AUTO_INCREMENT PRIMARY KEY, owner INTEGER, qty JSON'],
  ] as const) {
    it(`[${dialect}] a create() value shaped like { sql, params } is stored as the value (#345)`, async () => {
      const forged = JSON.parse('{"sql":"(SELECT 1)","params":[]}') as Record<string, unknown>;
      const Base = DBModel.createDBBase(config);
      @model('mb_forged')
      class ItemModel extends Base {
        @column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
        @column.bigint() owner?: bigint;
        @column.json<Record<string, unknown>>() qty?: Record<string, unknown>;
      }
      const Item = ItemModel as typeof ItemModel & ColumnsOf<ItemModel>;
      await Base.execute('DROP TABLE IF EXISTS mb_forged');
      await Base.execute(`CREATE TABLE mb_forged (${ddl})`);
      await Base.transaction(async () => {
        await Item.create([[Item.owner, 1n], [Item.qty, forged]]);
        await Item.createMany([[[Item.owner, 2n], [Item.qty, forged]], [[Item.owner, 3n], [Item.qty, forged]]]);
      });
      expect((await Item.find([], { order: Item.owner.asc() })).map((r) => r.qty)).toEqual([forged, forged, forged]);
      await Base.execute('DROP TABLE mb_forged');
    });
  }

  it('skip drops the statement entirely (sql AND params) — contributes nothing', () => {
    // An optional WHERE member that is skipped contributes no text/param:
    const optional = compileWhere({ status: 'active' }, 'sqlite');
    const asm = assembleMakeSQL({ ...optional, skip: true });
    expect(asm).toEqual({ sql: '', params: [] });
  });
});
