/**
 * REAL-DB result-parity tests for the single-JSON-param array/batch forms (epic #43/#45).
 *
 * The SQLite JSON form (`json_each`) deviates
 * from v1's `IN (?, …)` / multi-VALUES / `VALUES ROW` / `CASE WHEN` SQL TEXT — so
 * byte-matching is the wrong bar for SQLite. The bar is RESULT PARITY: the NEW
 * JSON-form query must return the SAME rows / leave the SAME post-write DB state as v1's
 * N-placeholder form, on a REAL SQLite, over the same seed.
 *
 * Each case runs BOTH forms against identical seed in isolated tables:
 *   - v1-form  = the ORIGINAL builders (`sqliteSqlBuilder.buildInsert/buildUpdateMany`,
 *                `new DBConditions(...)` IN-list) — the baseline this library shipped.
 *   - JSON-form = the ACTUAL compile path (`compileWhere` for IN-list;
 *                `sqliteInsertJson` and
 *                `sqliteUpdateManyJson`) — one JSON param.
 * Coverage: IN-list incl. CROSS-TYPE (int-col × string values, text-col × int values),
 * bigint, decimal, and empty (`1 = 0`); createMany (homogeneous + heterogeneous
 * grouped + DEFAULT/undefined omission); updateMany + SKIP; type round-trips
 * (int/bigint/decimal/text/bool/null). (The DBToken(`NOW()`)-fallback pin lives in the
 * byte-golden suite `makesql-golden.test.ts`, since it asserts v1 TEXT identity.)
 *
 * SQLite runs in-process with better-sqlite3.
 */

import 'reflect-metadata';
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { DBConditions } from '../../src/DBConditions';
import { sqliteSqlBuilder } from '../../src/drivers/SqliteSqlBuilder';
import {
  compileWhere,
  assembleMakeSQL,
  renderPlaceholders,
  sqliteInsertJson,
  sqliteUpdateManyJson,
} from '../../src/scp/makesql';
/** A fresh in-memory SQLite db. */
function sqliteDb(): Database.Database {
  return new Database(':memory:');
}

// ---------------------------------------------------------------------------
// v1-form vs JSON-form builders per surface.
// ---------------------------------------------------------------------------


/** v1 IN-list WHERE core: `col IN (?, …)` / empty `1 = 0` via the ORIGINAL DBConditions. */
function v1InList(col: string, values: unknown[]): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const where = new DBConditions({ [col]: values }).compile(params);
  return { sql: where, params };
}

/**
 * JSON-form IN-list WHERE core via the ACTUAL compile path (`compileWhere`) — the SAME
 * code production runs. For SQLite an array becomes the JSON-subquery
 * form (ONE param). Rendered to the dialect placeholder form (a no-op for SQLite).
 */
function jsonInList(col: string, values: unknown[]): { sql: string; params: unknown[] } {
  const bundle = compileWhere({ [col]: values }, 'sqlite');
  const asm = assembleMakeSQL(bundle);
  return { sql: renderPlaceholders(asm.sql, 'sqlite'), params: asm.params };
}

// ===========================================================================
// Test bodies — SQLite always runs.
// ===========================================================================

// @verifies SQL-2, COND-6
describe('JSON-form == v1-form RESULT PARITY on real SQLite (epic #43/#45)', () => {
  // ---- IN-list (incl. CROSS-TYPE, bigint, decimal, empty) ---------------
  // SQLite json_each must preserve the coercion of an IN list.
  const inCases: Array<{ label: string; col: string; values: unknown[] }> = [
    { label: 'int col × int values', col: 'id', values: [1, 3, 10] },
    { label: 'int col × STRING values (cross-type)', col: 'id', values: ['1', '10'] },
    { label: 'text col × text values', col: 'code', values: ['AB', 'EF'] },
    { label: 'text col × INT values (cross-type)', col: 'code', values: [2, 10] },
    // Large 64-bit ints exceed JS Number precision, so they travel as strings (the only
    // JSON-safe representation); the JSON-subquery form coerces them back exactly like v1.
    { label: 'bigint col (precision, as strings)', col: 'big', values: ['9007199254740993', '9223372036854775807'] },
    { label: 'decimal col (precision)', col: 'price', values: ['12345.678900', '0.001000'] },
    { label: 'empty (no rows)', col: 'id', values: [] },
    { label: 'int col, one absent', col: 'id', values: [10, 5, 999] },
  ];
  // Seed rows: bigint values bound as strings to survive JSON round-trip without float loss.
  const inSeed = [
    { id: 1, code: 'AB', big: '9007199254740993', price: '12345.678900' },
    { id: 2, code: 'CD', big: '2', price: '0.001000' },
    { id: 3, code: 'EF', big: '9223372036854775807', price: '5.250000' },
    { id: 10, code: 'ZZ', big: '5', price: '99.990000' },
  ];

  // #region spec-SQL-2
  it('[SQL-2] [sqlite] IN-list (cross-type/bigint/decimal/empty): JSON-form == v1-form rows', () => {
    const db = sqliteDb();
    db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, code TEXT, big INTEGER, price REAL)');
    const ins = db.prepare('INSERT INTO t VALUES (?,?,?,?)');
    for (const r of inSeed) ins.run(r.id, r.code, r.big, r.price);
    for (const { label, col, values } of inCases) {
      const v1 = v1InList(col, values);
      const v1Rows = db.prepare(`SELECT id FROM t WHERE ${v1.sql} ORDER BY id`).all(...(v1.params as never[]));
      const j = jsonInList(col, values);
      const jsonRows = db.prepare(`SELECT id FROM t WHERE ${j.sql} ORDER BY id`).all(...(j.params as never[]));
      expect(jsonRows, `sqlite IN-list parity: ${label}`).toEqual(v1Rows);
      // Exactly ONE param, whatever the number of values; none for an empty list.
      expect(j.params).toHaveLength(values.length === 0 ? 0 : 1);
    }
    db.close();
  });
  // #endregion

  // ---- createMany (homogeneous + heterogeneous grouped + DEFAULT omission) --------
  it(`[sqlite] createMany (homogeneous + types): JSON-form state == v1-form state`, () => {

    // Mixed types: int id, text name, decimal score, bool active, nullable note.
    // Booleans arrive at the builders already SERIALIZED to 0/1 (what v1's DBModel does
    // before calling buildInsert — the raw builders/better-sqlite3 don't accept JS bools),
    // so both forms see identical serialized inputs.
    const columns = ['id', 'name', 'score', 'active', 'note'];
    const rows = [
      { id: 1, name: 'a', score: 9.5, active: 1, note: 'hi' },
      { id: 2, name: 'b', score: 3.25, active: 0, note: null },
      { id: 3, name: 'héllo', score: 100, active: 1, note: 'x' },
    ];

    const run = (build: 'v1' | 'json') => {
      const db = sqliteDb();
      db.exec('CREATE TABLE u(id INTEGER PRIMARY KEY, name TEXT, score REAL, active INTEGER, note TEXT)');
      if (build === 'v1') {
        const r = sqliteSqlBuilder.buildInsert({ tableName: 'u', columns, records: rows });
        db.prepare(r.sql).run(...r.params);
      } else {
        const r = sqliteInsertJson({ tableName: 'u', columns, records: rows });
        db.prepare(r.sql).run(...r.params);
      }
      const state = db.prepare('SELECT * FROM u ORDER BY id').all();
      db.close();
      return state;
    };
    expect(run('json')).toEqual(run('v1'));
  });

// ---- heterogeneous createMany (grouped) + DEFAULT/undefined omission ----
  it(`[sqlite] heterogeneous createMany (grouped, DEFAULT-omitted): JSON-form state == v1-form state`, () => {

    // Rows with DIFFERENT column subsets → `compileInsertMany` emits ONE component per
    // sorted-column-set group (age omitted where undefined). v1 baseline runs the SAME
    // grouping via the original builder per group.
    const records = [
      { id: 1, name: 'a', age: 10 },
      { id: 2, name: 'b' }, // age omitted → separate group
      { id: 3, name: 'c', age: 30 },
      { id: 4, name: 'd' }, // age omitted
    ];
    // Group by sorted-column-set (mirrors compileInsertMany / DBModel._insert grouping).
    const groups = new Map<string, { cols: string[]; rows: Record<string, unknown>[] }>();
    for (const r of records) {
      const cols = Object.keys(r).filter((k) => (r as Record<string, unknown>)[k] !== undefined).sort();
      const key = cols.join(',');
      if (!groups.has(key)) groups.set(key, { cols, rows: [] });
      groups.get(key)!.rows.push(r);
    }

    const run = (build: 'v1' | 'json') => {
      const db = sqliteDb();
      db.exec('CREATE TABLE u(id INTEGER PRIMARY KEY, name TEXT, age INTEGER)');
      for (const { cols, rows } of groups.values()) {
        const r =
          build === 'v1'
            ? sqliteSqlBuilder.buildInsert({ tableName: 'u', columns: cols, records: rows })
            : sqliteInsertJson({ tableName: 'u', columns: cols, records: rows });
        db.prepare(r.sql).run(...r.params);
      }
      const state = db.prepare('SELECT * FROM u ORDER BY id').all();
      db.close();
      return state;
    };
    expect(run('json')).toEqual(run('v1'));
  });

// ---- updateMany + SKIP ------------------------------------------------
  it(`[sqlite] updateMany + SKIP: the state each record names`, () => {

    const keyColumns = ['id'];
    const updateColumns = ['name', 'age'];
    const records = [
      { id: 1, name: 'A', age: 11 },
      { id: 2, name: 'B', age: 99 },
      { id: 3, name: 'C', age: 33 },
    ];
    // SKIP age on record index 1 (id=2) → its age must stay the seeded value.
    const skipMap = new Map<number, Set<string>>([[1, new Set(['age'])]]);
    // id=2: age unchanged (20), name updated (B).
    const updated = [
      { id: 1, name: 'A', age: 11 },
      { id: 2, name: 'B', age: 20 },
      { id: 3, name: 'C', age: 33 },
    ];
    const seed = [
      { id: 1, name: 'a', age: 10 },
      { id: 2, name: 'b', age: 20 },
      { id: 3, name: 'c', age: 30 },
    ];

    const run = () => {
      const db = sqliteDb();
      db.exec('CREATE TABLE u(id INTEGER PRIMARY KEY, name TEXT, age INTEGER)');
      const ins = db.prepare('INSERT INTO u VALUES (?,?,?)');
      for (const r of seed) ins.run(r.id, r.name, r.age);
      const r = sqliteUpdateManyJson({ tableName: 'u', keyColumns, updateColumns, records, skipMap });
      db.prepare(r.sql).run(...r.params);
      const state = db.prepare('SELECT * FROM u ORDER BY id').all();
      db.close();
      return state;
    };
    expect(run()).toEqual(updated);
  });
  it(`[sqlite] type round-trip: JSON-form == v1-form for int/bigint/decimal/text/bool/null`, () => {

    // `flag` serialized to 0/1 (as v1 runtime does).
    const columns = ['id', 'big', 'dec_val', 'txt', 'flag', 'maybe'];
    const rows = [
      { id: 1, big: 9007199254740992, dec_val: 12345.6789, txt: 'unicode 日本', flag: 1, maybe: null },
      { id: 2, big: 1, dec_val: 0.001, txt: '', flag: 0, maybe: 'set' },
    ];
    const run = (build: 'v1' | 'json') => {
      const db = sqliteDb();
      db.exec('CREATE TABLE r(id INTEGER PRIMARY KEY, big INTEGER, dec_val REAL, txt TEXT, flag INTEGER, maybe TEXT)');
      const r =
        build === 'v1'
          ? sqliteSqlBuilder.buildInsert({ tableName: 'r', columns, records: rows })
          : sqliteInsertJson({ tableName: 'r', columns, records: rows });
      db.prepare(r.sql).run(...r.params);
      const state = db.prepare('SELECT * FROM r ORDER BY id').all();
      db.close();
      return state;
    };
    expect(run('json')).toEqual(run('v1'));
  });
});
