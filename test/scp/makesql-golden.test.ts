/**
 * Golden byte-parity tests for the LOCKED `makeSQL` model (epic #43 / design #45).
 *
 * The GOLDEN is the ORIGINAL tuned builders' ACTUAL output. For each surface we DRIVE
 * the original (`DBConditions` / `DBValues`, `postgres|mysql|sqliteSqlBuilder`,
 * `LazyRelationContext`) to emit the expected
 * `{ sql, params }`, freeze THAT, and assert the `makeSQL` compile + `assembleMakeSQL`
 * + `renderPlaceholders` reproduces it byte-for-byte. Nothing is compared v2-to-v2.
 *
 * Covers checklist A (WHERE), B (CRUD/tail), C (relations) across PG/MySQL/SQLite.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- capturing-model harness needs casts */
import { isResendableStatement } from '../../src/scp/raw';
import { describe, it, expect } from 'vitest';
import 'reflect-metadata';
import { DBModel } from '../../src/DBModel';
import { column, model } from '../../src/decorators';
import type { ConditionObject } from '../../src/DBConditions';
import { LazyRelationContext } from '../../src/LazyRelation';
import { DBConditions } from '../../src/DBConditions';
import { dbNotNull, dbCast, dbCastIn, dbTupleIn, dbImmediate, dbDynamic, dbRaw, DBExists, DBSubquery, DBImmediateValue, parentRef } from '../../src/DBValues';
import { postgresSqlBuilder } from '../../src/drivers/PostgresSqlBuilder';
import { mysqlSqlBuilder } from '../../src/drivers/MysqlSqlBuilder';
import { sqliteSqlBuilder } from '../../src/drivers/SqliteSqlBuilder';
import type { SqlBuilder } from '../../src/drivers/types';
import {
  assembleMakeSQL,
  renderPlaceholders,
  compileWhere,
  compileSelect,
  compileInsertMany,
  compileUpdateMany,
  compileSingleKeyUnlimited,
  compileSingleKeyLimited,
  compileCompositeKeyStaticUnlimited,
  compileCompositeKeyStaticLimited,
  compileWriteNode,
  keysOfWhole,
  type Dialect,
  type MakeSQL,
} from '../../src/scp/makesql';
import { PLACEHOLDER_KEYS } from '../../src/scp/makesql/compile-relation';
import { laidOut, LIST_MARK } from '../../src/scp/makesql/value-lists';

type Rendered = { sql: string; params: unknown[] };

/** Assemble a compiled makeSQL bundle and render the dialect placeholder form. */
function render(node: MakeSQL, dialect: Dialect): Rendered {
  const asm = assembleMakeSQL(node);
  return { sql: renderPlaceholders(asm.sql, dialect), params: asm.params };
}

const pgFmt = (ph: string, t: string) => `${ph}::${t}`;
const dialects: Dialect[] = ['postgres', 'mysql', 'sqlite'];
const builderOf: Record<Dialect, SqlBuilder> = {
  postgres: postgresSqlBuilder,
  mysql: mysqlSqlBuilder,
  sqlite: sqliteSqlBuilder,
};

// ===========================================================================
// A. WHERE / conditions / values — golden = DBConditions.compile output.
// ===========================================================================
// @verifies COND-1, COND-3, COND-10
describe('A. WHERE — makeSQL byte-matches DBConditions (all constructs)', () => {
  const constructs: Array<[string, any]> = [
    ['equality', { status: 'active', author_id: 7 }],
    ['!= custom-op', { 'age <> ?': 5 }],
    ['< <= > >= custom-op', { 'age >= ?': 18 }],
    ['IN list', { id: [1, 2, 3] }],
    ['empty IN → 1 = 0', { id: [] }],
    ['IS NULL', { deleted_at: null }],
    ['IS NOT NULL', { email: dbNotNull() }],
    ['boolean literal = TRUE', { is_active: true }],
    ['boolean literal = FALSE', { is_active: false }],
    ['LIKE (raw)', { __raw__: ['name LIKE ?', ['%x%']] }],
    ['ILIKE (raw)', { __raw__: ['name ILIKE ?', ['%x%']] }],
    ['BETWEEN (custom-op)', { 'age BETWEEN ? AND ?': [18, 65] }],
    ['NOT IN (raw)', { __raw__: ['id NOT IN (?, ?)', [1, 2]] }],
    ['cast ::uuid', { id: dbCast('123e4567', 'uuid') }],
    ['cast array IN(::uuid)', { id: dbCastIn(['u1', 'u2'], 'uuid') }],
    ['cast array empty → 1 = 0', { id: dbCastIn([], 'uuid') }],
    ['dynamic col = fn(?)', { search: dbDynamic("to_tsvector('en', ?)", ['q']) }],
    ['immediate col = NOW()', { created_at: dbImmediate('NOW()') }],
    ['raw expr value', { updated_at: dbRaw('NOW()') }],
    ['tuple/composite IN', { __tuple__: dbTupleIn(['tenant_id', 'id'], [[1, 10], [2, 20]]) }],
    ['AND grouping (nested)', { a: 1, __nested__: new DBConditions({ b: 2, c: 3 }) }],
    ['OR / parens', { __or__: [{ a: 1 }, { b: 2 }] }],
    ['empty AND → drop', {}],
  ];

  // A list, and a list of key tuples, is ONE parameter on PostgreSQL and SQLite: `DBConditions` writes it with the formatter of the
  // dialect, where the plain cast formatter gives a placeholder per value, as MySQL has one. That both name the same rows is in json-array-parity.test.ts.
  const LISTS: Record<string, Record<Dialect, Rendered>> = {
    'IN list': {
      postgres: { sql: 'id = ANY($1)', params: [[1, 2, 3]] },
      mysql: { sql: 'id IN (?, ?, ?)', params: [1, 2, 3] },
      sqlite: { sql: 'id IN (SELECT +value FROM json_each(?))', params: ['[1,2,3]'] },
    },
    'cast array IN(::uuid)': {
      postgres: { sql: 'id = ANY($1::uuid[])', params: [['u1', 'u2']] },
      mysql: { sql: 'id IN (?, ?)', params: ['u1', 'u2'] },
      sqlite: { sql: 'id IN (SELECT +value FROM json_each(?))', params: ['["u1","u2"]'] },
    },
    'tuple/composite IN': {
      postgres: { sql: '(tenant_id, id) IN (SELECT * FROM UNNEST($1::bigint[], $2::bigint[]))', params: [[1, 2], [10, 20]] },
      mysql: { sql: '(tenant_id, id) IN ((?, ?), (?, ?))', params: [1, 10, 2, 20] },
      sqlite: { sql: "(tenant_id, id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))", params: ['[[1,10],[2,20]]'] },
    },
  };

  for (const dialect of dialects) {
    for (const [name, cond] of constructs) {
      it(`[${dialect}] ${name}`, () => {
        const got = render(compileWhere(cond, dialect), dialect);
        if (name in LISTS) {
          expect(got).toEqual(LISTS[name][dialect]);
          return;
        }
        // Every other construct: byte-match to v1 DBConditions output.
        const params: unknown[] = [];
        const formatter = dialect === 'postgres' ? pgFmt : (ph: string) => ph;
        const goldenSql = new DBConditions(cond).compile(params, formatter);
        const golden: Rendered = { sql: renderPlaceholders(goldenSql, dialect), params };
        expect(got.sql).toBe(golden.sql);
        expect(got.params).toEqual(golden.params);
      });
    }
  }
});

// ===========================================================================
// A/B. IN(subquery) / NOT IN / EXISTS / NOT EXISTS / correlated — via DBModel helpers.
// ===========================================================================
// @verifies COND-5
describe('A. subquery / EXISTS — makeSQL byte-matches DBModel.inSubquery/exists', () => {
  class SubBase extends DBModel {
    static getDriverType(): Dialect {
      return 'postgres';
    }
  }
  class Usr extends SubBase {
    protected static TABLE_NAME = 'users';
    id?: number;
    tenant_id?: number;
  }
  class Ord extends SubBase {
    protected static TABLE_NAME = 'orders';
    user_id?: number;
    status?: string;
  }

  void Ord;

  it('IN(subquery) single key', () => {
    const cond = (Usr as any).inSubquery(
      [[{ columnName: 'id', tableName: 'users' }, { columnName: 'user_id', tableName: 'orders' }]],
      [[{ columnName: 'status', tableName: 'orders' }, 'paid']]
    );
    const condObj = { [cond[0]]: cond[1] };
    const params: unknown[] = [];
    const goldenSql = new DBConditions(condObj).compile(params, pgFmt);
    const golden = { sql: renderPlaceholders(goldenSql, 'postgres'), params };
    const got = render(compileWhere(condObj, 'postgres'), 'postgres');
    expect(got.sql).toBe(golden.sql);
    expect(got.params).toEqual(golden.params);
    expect(golden.sql).toContain('users.id IN (SELECT orders.user_id FROM orders WHERE orders.status =');
  });

  // #47: byte-assert composite (a,b) IN(subquery) on ALL dialects (was PG only). The row-value
  // IN-subquery construct is dialect-INVARIANT in DBConditions (only the placeholder renderer
  // differs — `$N` on PG vs `?` on MySQL/SQLite), so every dialect byte-matches v1 DBConditions.
  // The matching live vector (CompInSubquery) proves it EXECUTES on real PG + MySQL.
  for (const dialect of dialects) {
    it(`[${dialect}] NOT IN(subquery) + composite (a,b) IN(subquery)`, () => {
      // NOT IN subquery.
      const notIn = new DBSubquery(
        [{ columnName: 'id', tableName: 'users' }],
        'banned',
        [{ columnName: 'user_id', tableName: 'banned' }],
        [],
        'NOT IN'
      );
      // Composite (tenant_id, id) IN (SELECT …).
      const comp = new DBSubquery(
        [
          { columnName: 'tenant_id', tableName: 'users' },
          { columnName: 'id', tableName: 'users' },
        ],
        'orders',
        [
          { columnName: 'tenant_id', tableName: 'orders' },
          { columnName: 'user_id', tableName: 'orders' },
        ],
        [{ column: { columnName: 'status', tableName: 'orders' }, value: 'paid' }],
        'IN'
      );
      const formatter = dialect === 'postgres' ? pgFmt : (ph: string) => ph;
      for (const ex of [notIn, comp]) {
        const condObj = { __subquery__: ex };
        const params: unknown[] = [];
        const goldenSql = new DBConditions(condObj).compile(params, formatter);
        const golden = { sql: renderPlaceholders(goldenSql, dialect), params };
        const got = render(compileWhere(condObj, dialect), dialect);
        expect(got.sql).toBe(golden.sql);
        expect(got.params).toEqual(golden.params);
      }
      // The composite lhs renders as a row-value tuple on every dialect (v1-sourced text).
      const compSql = renderPlaceholders(new DBConditions({ __subquery__: comp }).compile([], formatter), dialect);
      expect(compSql).toContain('(users.tenant_id, users.id) IN (SELECT orders.tenant_id, orders.user_id FROM orders WHERE orders.status =');
    });
  }

  it('= ANY(?::type[]) scalar-array condition (PG) via raw', () => {
    const condObj = { __raw__: ['users.id = ANY(?::uuid[])', [['u1', 'u2']]] };
    const params: unknown[] = [];
    const goldenSql = new DBConditions(condObj).compile(params, pgFmt);
    const golden = { sql: renderPlaceholders(goldenSql, 'postgres'), params };
    const got = render(compileWhere(condObj, 'postgres'), 'postgres');
    expect(got.sql).toBe(golden.sql);
    expect(got.params).toEqual(golden.params);
    expect(golden.sql).toBe('users.id = ANY($1::uuid[])');
    expect(golden.params).toEqual([['u1', 'u2']]);
  });

  it('EXISTS / NOT EXISTS correlated (via DBExists + parentRef)', () => {
    for (const [not, kw] of [[false, 'EXISTS'], [true, 'NOT EXISTS']] as const) {
      const ex = new DBExists(
        'orders',
        [{ column: { columnName: 'user_id', tableName: 'orders' }, value: parentRef({ columnName: 'id', tableName: 'users' }) }],
        not
      );
      const condObj = { __exists__: ex };
      const params: unknown[] = [];
      const goldenSql = new DBConditions(condObj).compile(params, pgFmt);
      const golden = { sql: renderPlaceholders(goldenSql, 'postgres'), params };
      const got = render(compileWhere(condObj, 'postgres'), 'postgres');
      expect(got.sql).toBe(golden.sql);
      expect(got.params).toEqual(golden.params);
      expect(golden.sql).toBe(`${kw} (SELECT 1 FROM orders WHERE orders.user_id = users.id)`);
    }
  });
});

// ===========================================================================
// A2 (#97). Typed subquery / parentRef SUGAR — the removed authoring layer (`SemanticBehavior` /
// `emitRead` / `publishBehaviors` / the typed `col`/`inSubquery`/`notInSubquery`/`exists`/`notExists`
// sugar) used to author each construct and read back the WHERE fragment the publish-time lowering
// produced, proving that lowering was byte-identical to v1's typed API. That authoring surface is
// REMOVED with no replacement, so there is no sugar left to prove a "lowering" for. The SAME WHERE
// constructs the sugar used to lower TO (`DBSubquery`/`DBExists` inside a condition object) are still
// reachable directly through `compileWhere` (the SSoT the lowering itself compiled through), so the
// golden is kept by driving `compileWhere` directly. GOLDEN = v1 DBConditions.compile output (same
// technique as section A).
// ===========================================================================
// @verifies COND-5, COND-2
describe('A2 (#97). typed subquery / parentRef sugar — byte-matches v1 typed API', () => {
  for (const dialect of dialects) {
    const fmt = dialect === 'postgres' ? pgFmt : (ph: string) => ph;

    it(`[${dialect}] IN(subquery) / NOT IN(subquery) == v1 Model.inSubquery/notInSubquery`, () => {
      for (const op of ['IN', 'NOT IN'] as const) {
        // v1 golden: Model.inSubquery / notInSubquery → DBSubquery → DBConditions.compile.
        const sub = new DBSubquery(
          [{ columnName: 'author_id', tableName: 'posts' }],
          'users',
          [{ columnName: 'id', tableName: 'users' }],
          [{ column: { columnName: 'name', tableName: 'users' }, value: 'Ada' }],
          op,
        );
        const condObj = { __subquery__: sub };
        const params: unknown[] = [];
        const goldenSql = renderPlaceholders(new DBConditions(condObj).compile(params, fmt), dialect);
        const got = render(compileWhere(condObj, dialect), dialect);
        expect(got.sql).toBe(goldenSql);
        expect(got.params).toEqual(params);
      }
    });

    it(`[${dialect}] EXISTS / NOT EXISTS + parentRef == v1 Model.exists/notExists + parentRef`, () => {
      for (const not of [false, true]) {
        const ex = new DBExists(
          'orders',
          [{ column: { columnName: 'user_id', tableName: 'orders' }, value: parentRef({ columnName: 'id', tableName: 'posts' }) }],
          not,
        );
        const condObj = { __exists__: ex };
        const params: unknown[] = [];
        const goldenSql = renderPlaceholders(new DBConditions(condObj).compile(params, fmt), dialect);
        const got = render(compileWhere(condObj, dialect), dialect);
        expect(got.sql).toBe(goldenSql);
        expect(got.params).toEqual(params);
      }
    });
  }
});

// ===========================================================================
// B. CRUD — golden = original dialect builders.
// ===========================================================================
// ---------------------------------------------------------------------------
// De-tautologized INSERT golden: the golden is the REAL `DBModel._insert`
// production output, captured by a subclass that records each `execute(sql, params)`
// instead of running it (the same capture technique the relation goldens use, but on
// the WRITE path — `_insert` goes through `execute`, not `query`). v2's
// `compileInsertMany` composition is asserted to byte-match the captured statements —
// same statements, same GROUPING, same params/order — NOT re-derived from `buildInsert`.
// ---------------------------------------------------------------------------

/** A DBModel subclass that captures each INSERT statement `_insert` would execute. */
function makeInsertModel(driver: Dialect): {
  Model: typeof DBModel;
  captures: Rendered[];
} {
  const captures: Rendered[] = [];
  class Base extends DBModel {
    static getDriverType(): Dialect {
      return driver;
    }
    // Writes normally require a live transaction; the golden captures SQL only.
    protected static _checkWriteAllowed(): void {}
    // `_insert` calls `this._execute(sql, params, key)` — record instead of running.
    static _execute(sqlOrFragment: any, params?: any): any {
      captures.push({ sql: sqlOrFragment as string, params: (params ?? []) as unknown[] });
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
  }
  class Users extends Base {
    protected static TABLE_NAME = 'users';
    protected static SELECT_COLUMN = '*';
  }
  return { Model: Users as unknown as typeof DBModel, captures };
}

/** Drive the REAL `_insert`; return every captured statement, dialect-rendered. */
async function captureInsert(
  driver: Dialect,
  records: Record<string, unknown>[],
  options: Record<string, unknown> = {}
): Promise<Rendered[]> {
  const { Model, captures } = makeInsertModel(driver);
  captures.length = 0;
  await (Model as any)._insert(records, options);
  return captures.map((c) => ({ sql: renderPlaceholders(c.sql, driver), params: c.params }));
}

/** v2: compile the createMany into composed makeSQL components; render each. */
function renderComponents(components: MakeSQL[], dialect: Dialect): Rendered[] {
  return components.map((c) => render(c, dialect));
}

// ---------------------------------------------------------------------------
// NEW JSON-form golden (MySQL/SQLite) — the INTENTIONAL deviation from v1's
// N-placeholder multi-VALUES (epic #43/#45). This is an INDEPENDENT generator (it does
// NOT call the v2 compile) so the golden is a real target: a group's rows go as ONE JSON
// param, expanded server-side: records for MySQL (JSON_TABLE), lists of values for SQLite (json_each).
// RESULT PARITY with v1's multi-VALUES is proven on real DBs in json-array-parity.test.ts.
// ---------------------------------------------------------------------------

/** Infer the MySQL JSON_TABLE COLUMNS type + SELECT expr for a column from EVERY value (golden mirror, #378). */
function jtColType(col: string, rows: Record<string, unknown>[]): { t: string; sel: (r: string) => string } {
  const values = rows.map((r) => r[col]).filter((v) => v !== null && v !== undefined);
  const isInt = (v: unknown) => typeof v === 'boolean' || typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v));
  if (values.length > 0 && values.every(isInt)) return { t: 'BIGINT', sel: (r) => r };
  if (values.length > 0 && values.every((v) => isInt(v) || typeof v === 'number')) return { t: 'DECIMAL(65,30)', sel: (r) => r };
  if (values.length > 0 && values.every((v) => typeof v === 'object')) return { t: 'JSON', sel: (r) => r };
  return { t: 'JSON', sel: (r) => `JSON_UNQUOTE(${r})` };
}

/** Serialize a group's rows to the ONE JSON param string (undefined → null, cols only). */
function groupJson(dialect: 'mysql' | 'sqlite', rows: Record<string, unknown>[], cols: string[]): string {
  return JSON.stringify(rows.map((r) => (dialect === 'sqlite' ? cols.map((c) => r[c] ?? null) : Object.fromEntries(cols.map((c) => [c, r[c] ?? null])))));
}

/** Expected NEW JSON-form INSERT statement for one homogeneous group. */
function goldenInsertJson(
  dialect: 'mysql' | 'sqlite',
  tableName: string,
  cols: string[],
  rows: Record<string, unknown>[],
  opts: { onConflict?: string[]; onConflictIgnore?: boolean; onConflictUpdate?: 'all' | string[]; returning?: string } = {}
): Rendered {
  const param = groupJson(dialect, rows, cols);
  let source: string;
  if (dialect === 'mysql') {
    const jt = cols.map((c) => `${c} ${jtColType(c, rows).t} PATH '$.${c}'`).join(', ');
    const sel = cols.map((c) => jtColType(c, rows).sel(`jt.${c}`)).join(', ');
    source = `SELECT ${sel} FROM JSON_TABLE(?, '$[*]' COLUMNS(${jt})) jt`;
  } else {
    source = `SELECT ${cols.map((_, i) => `json_extract(value, '$[${i}]')`).join(', ')} FROM json_each(?)`;
  }
  let sql: string;
  const list = `${tableName} (${cols.join(', ')})`;
  if (opts.onConflict && opts.onConflictIgnore) {
    sql = dialect === 'mysql' ? `INSERT INTO ${list} ${source}${opts.returning ? '' : ` ON DUPLICATE KEY UPDATE ${opts.onConflict[0]} = ${tableName}.${opts.onConflict[0]}`}` : `INSERT INTO ${list} ${source} WHERE true ON CONFLICT (${opts.onConflict.join(', ')}) DO NOTHING`;
  } else if (opts.onConflict && opts.onConflictUpdate) {
    const upd = opts.onConflictUpdate === 'all' ? cols : opts.onConflictUpdate;
    sql = dialect === 'mysql'
      ? `INSERT INTO ${list} ${source} ON DUPLICATE KEY UPDATE ${upd.map((c) => `${c} = VALUES(${c})`).join(', ')}`
      // #67: SQLite requires `WHERE true` between the SELECT source and ON CONFLICT in an
      // INSERT…SELECT…upsert (else `near "DO": syntax error`) — mirror the fixed sqliteInsertJson.
      : `INSERT INTO ${list} ${source} WHERE true ON CONFLICT (${opts.onConflict.join(', ')}) DO UPDATE SET ${upd.map((c) => `${c} = excluded.${c}`).join(', ')}`;
  } else {
    sql = `INSERT INTO ${list} ${source}`;
  }
  if (opts.returning && dialect === 'sqlite') sql += ` RETURNING ${opts.returning}`; // MySQL has none (#130)
  return { sql, params: [param] };
}

// @verifies SQL-2, CRUD-5, COND-6
describe('B. INSERT single & batch — makeSQL byte-matches REAL DBModel._insert (captured)', () => {
  for (const dialect of dialects) {
    // PG and MySQL golden = REAL `_insert` (byte-match v1: UNNEST / a VALUES row per record). SQLite golden = the
    // single-JSON-param form (independent `goldenInsertJson`).
    const captured = dialect !== 'sqlite';
    const jd = dialect as 'mysql' | 'sqlite';

    it(`[${dialect}] single INSERT`, async () => {
      const records = [{ id: 1, name: 'a' }];
      const got = renderComponents(compileInsertMany(dialect, { tableName: 'users', records, rawRecords: records, returning: 'id' }), dialect);
      const golden = captured
        ? await captureInsert(dialect, records, { returning: 'id' })
        : [goldenInsertJson(jd, 'users', ['id', 'name'], records, { returning: 'id' })];
      expect(got.length).toBe(golden.length);
      expect(got).toEqual(golden);
    });

    it(`[${dialect}] homogeneous batch INSERT (single grouped statement)`, async () => {
      const records = [{ id: 1, name: 'a' }, { id: 2, name: 'b' }];
      const got = renderComponents(compileInsertMany(dialect, { tableName: 'users', records, rawRecords: records, returning: 'id' }), dialect);
      const golden = captured
        ? await captureInsert(dialect, records, { returning: 'id' })
        : [goldenInsertJson(jd, 'users', ['id', 'name'], records, { returning: 'id' })];
      // Homogeneous → exactly ONE INSERT component (still ONE param for MySQL/SQLite).
      expect(golden.length).toBe(1);
      expect(got.length).toBe(1);
      if (!captured) expect(got[0].params.length).toBe(1); // single JSON param, no N-explosion
      expect(got).toEqual(golden);
    });

    it(`[${dialect}] upsert: createMany + ON CONFLICT DO UPDATE (all)`, async () => {
      const records = [{ id: 1, name: 'a' }, { id: 2, name: 'b' }];
      const opts = { onConflict: ['id'], onConflictUpdate: 'all' as const, returning: 'id' };
      const got = renderComponents(
        compileInsertMany(dialect, { tableName: 'users', records, rawRecords: records, ...opts }),
        dialect
      );
      const golden = captured
        ? await captureInsert(dialect, records, opts)
        : [goldenInsertJson(jd, 'users', ['id', 'name'], records, opts)];
      expect(got.length).toBe(golden.length);
      expect(got).toEqual(golden);
    });

    it(`[${dialect}] HETEROGENEOUS createMany → MULTIPLE grouped INSERT components`, async () => {
      // Rows with DIFFERENT column subsets: {id,name}, {id,name,age}, {id,name}.
      // Grouping by sorted-column-set pattern → 2 statements ({id,name} batch, then
      // {age,id,name} single). Kept identical to v1's grouping on ALL dialects; only the
      // per-group VALUES text differs (MySQL/SQLite → single JSON param).
      const records = [
        { id: 1, name: 'a' },
        { id: 2, name: 'b', age: 20 },
        { id: 3, name: 'c' },
      ];
      const components = compileInsertMany(dialect, { tableName: 'users', records, rawRecords: records, returning: 'id' });
      const got = renderComponents(components, dialect);
      const golden = captured
        ? await captureInsert(dialect, records, { returning: 'id' })
        : [
            goldenInsertJson(jd, 'users', ['id', 'name'], [records[0], records[2]], { returning: 'id' }),
            goldenInsertJson(jd, 'users', ['age', 'id', 'name'], [records[1]], { returning: 'id' }),
          ];
      expect(golden.length).toBe(2);
      expect(components.length).toBe(2);
      expect(got).toEqual(golden);
      // Grouping (same on all dialects): first-seen {id,name}, then {age,id,name}.
      expect(components[0].sql).toContain('(id, name)');
      expect(components[1].sql).toContain('(age, id, name)');
      if (!captured) {
        // Each group is ONE JSON param — no per-row placeholder explosion.
        got.forEach((g) => expect(g.params.length).toBe(1));
      }
    });

    it(`[${dialect}] HETEROGENEOUS via DEFAULT/undefined omission → split by column-presence`, async () => {
      // A DB-DEFAULT column is expressed by OMITTING it from the row's column set (never
      // a `DEFAULT` literal). `_insert` drops a column when its value is `undefined` OR a
      // `DBImmediateValue('DEFAULT')`, so these rows fall into a DIFFERENT column-set
      // pattern → a separate grouped statement. No `DEFAULT` text appears anywhere.
      const records = [
        { id: 1, name: 'a', age: 10 },
        { id: 2, name: 'b', age: new DBImmediateValue('DEFAULT') },
        { id: 3, name: 'c', age: undefined },
        { id: 4, name: 'd', age: 40 },
      ];
      const components = compileInsertMany(dialect, { tableName: 'users', records, rawRecords: records, returning: 'id' });
      const got = renderComponents(components, dialect);
      const golden = captured
        ? await captureInsert(dialect, records, { returning: 'id' })
        : [
            goldenInsertJson(jd, 'users', ['age', 'id', 'name'], [records[0], records[3]], { returning: 'id' }),
            goldenInsertJson(jd, 'users', ['id', 'name'], [{ id: 2, name: 'b' }, { id: 3, name: 'c' }], { returning: 'id' }),
          ];
      expect(golden.length).toBe(2);
      expect(components.length).toBe(2);
      expect(got).toEqual(golden);
      // No DEFAULT literal; `age` simply disappears from group 2.
      expect(components[0].sql).toContain('(age, id, name)');
      expect(components[1].sql).toContain('(id, name)');
      expect(components[1].sql).not.toContain('age');
      expect(got.map((g) => g.sql).join('')).not.toContain('DEFAULT');
    });
  }
});

// @verifies COND-8
describe('B. createMany DBToken(NOW()) → v1 builder FALLBACK (not JSON form), byte-pinned', () => {
  // A DBToken value (e.g. NOW()) cannot be JSON-encoded, so its group MUST fall back to
  // the ORIGINAL multi-VALUES builder on MySQL/SQLite (the JSON_TABLE / json_each path is
  // skipped for that group). Pin the fallback to the v1 builder's exact text.
  for (const dialect of ['mysql', 'sqlite'] as const) {
    it(`[${dialect}] group with NOW() token falls back to v1 buildInsert (byte-match)`, () => {
      const records = [{ id: 1, name: 'a', created_at: dbRaw('NOW()') }];
      const columns = ['created_at', 'id', 'name']; // sorted column set
      const golden = builderOf[dialect].buildInsert({ tableName: 'users', columns, records });
      const components = compileInsertMany(dialect, { tableName: 'users', records, rawRecords: records });
      expect(components.length).toBe(1);
      const got = render(components[0], dialect);
      // Byte-identical to v1 (NOW() inlined, id/name as ? — NOT a JSON_TABLE/json_each form).
      expect(got.sql).toBe(renderPlaceholders(golden.sql, dialect));
      expect(got.params).toEqual(golden.params);
      expect(got.sql).toContain('VALUES (NOW(),');
      expect(got.sql).not.toContain('JSON_TABLE');
      expect(got.sql).not.toContain('json_each');
    });
  }
});

// @verifies CRUD-2
describe('B. RETURNING forms — bare / t.col alias (PG) / table.col (SQLite) / MySQL none', () => {
  it('buildReturning per dialect matches the anchor forms', () => {
    // PG batch UPDATE uses `t.col` alias; SQLite uses `table.col`; MySQL = undefined.
    expect(postgresSqlBuilder.buildReturning('users', ['id', 'name'], 't')).toBe('t.id, t.name');
    expect(postgresSqlBuilder.buildReturning('users', ['id'])).toBe('id'); // bare (no alias)
    expect(sqliteSqlBuilder.buildReturning('users', ['id', 'name'])).toBe('users.id, users.name');
    expect(mysqlSqlBuilder.buildReturning('users', ['id'])).toBeUndefined();
  });
  it('batch UPDATE carries the t.col RETURNING alias (PG)', () => {
    const returning = postgresSqlBuilder.buildReturning('users', ['id'], 't')!;
    const opts = {
      tableName: 'users',
      keyColumns: ['id'],
      updateColumns: ['name'],
      records: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }],
      rawRecords: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }],
      returning,
    };
    const golden = postgresSqlBuilder.buildUpdateMany(opts as any);
    const got = render(compileUpdateMany('postgres', opts as any), 'postgres');
    expect(got.sql).toBe(renderPlaceholders(golden.sql, 'postgres'));
    expect(got.sql).toContain('RETURNING t.id');
    expect(got.params).toEqual(golden.params);
  });
});

// @verifies COND-6, SQL-2
describe('B. batch UPDATE (+SKIP-column) — makeSQL byte-matches dialect builders', () => {
  const opts = {
    tableName: 'users',
    keyColumns: ['id'],
    updateColumns: ['name', 'age'],
    records: [{ id: 1, name: 'a', age: 10 }, { id: 2, name: 'b', age: 20 }],
    rawRecords: [{ id: 1, name: 'a', age: 10 }, { id: 2, name: 'b', age: 20 }],
    skipMap: new Map([[1, new Set(['age'])]]),
    returning: 'id',
  };
  // MySQL writes its rows as `VALUES ROW(…)`, as v1. SQLite golden = the JSON form (frozen literal), a deviation OVER v1's
  // CASE-WHEN. SKIP-column logic preserved. RESULT
  // PARITY with v1 proven on real DBs in json-array-parity.test.ts.
  const mysqlUpdGolden: Rendered = {
    sql:
      'UPDATE users AS t JOIN (VALUES ROW(?, ?, ?, ?), ROW(?, ?, ?, ?)) AS v(id, name, age, _skip_age) ON t.id = v.id ' +
      'SET t.name = v.name, t.age = IF(v._skip_age, t.age, v.age)',
    params: [1, 'a', 10, false, 2, 'b', 20, true],
  };
  const sqliteUpdGolden: Rendered = {
    sql:
      'UPDATE users SET name = v.name, age = CASE WHEN v._skip_age THEN users.age ELSE v.age END ' +
      "FROM (SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS name, json_extract(value, '$[2]') AS age, json_extract(value, '$[3]') AS _skip_age FROM json_each(?)) AS v " +
      'WHERE users.id = v.id RETURNING id',
    params: [JSON.stringify([[1, 'a', 10, 0], [2, 'b', 20, 1]])],
  };

  for (const dialect of dialects) {
    it(`[${dialect}] batch UPDATE + SKIP`, () => {
      const got = render(compileUpdateMany(dialect, opts as any), dialect);
      if (dialect === 'postgres') {
        const golden = postgresSqlBuilder.buildUpdateMany(opts as any);
        expect(got.sql).toBe(renderPlaceholders(golden.sql, dialect));
        expect(got.params).toEqual(golden.params);
      } else {
        expect(got).toEqual(dialect === 'mysql' ? mysqlUpdGolden : sqliteUpdGolden);
      }
    });
  }
});

// @verifies CRUD-6, COND-1
describe('B. single UPDATE — the SET values are cast by their column types', () => {
  for (const dialect of dialects) {
    it(`[${dialect}] single UPDATE per-col cast (PG) — SET cast text`, async () => {
      // The statement `DBModel._update` sends: a PG column of a cast type is written `?::<type>`, others bare.
      const { Model, captures } = makeWriteModel(dialect);
      @model('users')
      class Users extends (Model as typeof DBModel) {
        @column.bigint() id?: bigint;
        @column.text() name?: string;
        @column.uuid() id_ext?: string;
      }
      await (Users as any)._update({ id: 5 }, { name: 'x', id_ext: 'u1' }, { returning: ['id'] });
      expect(captures.length).toBe(1);
      expect(renderPlaceholders(captures[0].sql, dialect)).toBe(
        {
          postgres: 'UPDATE users SET name = $1, id_ext = $2::uuid WHERE id = $3 RETURNING id',
          mysql: 'UPDATE users SET name = ?, id_ext = ? WHERE id = ?', // MySQL has no RETURNING
          sqlite: 'UPDATE users SET name = ?, id_ext = ? WHERE id = ? RETURNING id',
        }[dialect]
      );
      expect(captures[0].params).toEqual(['x', 'u1', 5]);
    });
  }
});

// ---------------------------------------------------------------------------
// v1-PINNED SELECT / write scaffold golden source (#47 Finding A).
//
// The SELECT scaffold (SELECT/FROM/JOIN/WHERE/GROUP BY/ORDER BY/LIMIT/OFFSET/
// FOR UPDATE/append/CTE) is a VERBATIM hand-copy of v1 `DBModel._buildSelectSQL`. A golden built by
// calling `compileSelect` (the v2 copy) against ITSELF is v2-to-v2 — perturbing v1 leaves it
// GREEN (the #43 `::text[]` class of drift). These helpers DRIVE the REAL v1 methods
// (the internal `_buildSelectSQL` the builder `find()` uses) so the golden MOVES when v1 source is
// perturbed. Negative asserts below prove the pin (perturb → FAIL).
// ---------------------------------------------------------------------------

/** A DBModel subclass exposing the internal `_buildSelectSQL` for a given dialect. */
function makeSelectModel(driver: Dialect, tableName: string, selectCol: string): typeof DBModel {
  class Base extends DBModel {
    static getDriverType(): Dialect { return driver; }
  }
  class M extends Base {
    protected static TABLE_NAME = tableName;
    protected static SELECT_COLUMN = selectCol;
    // `_buildSelectSQL` is protected — expose it for the golden.
    static v1Select(cond: any, opts: any): { sql: string; params: unknown[] } {
      return (this as any)._buildSelectSQL(cond, opts);
    }
  }
  return M as unknown as typeof DBModel;
}

/**
 * v1 golden for a SELECT: the DIRECT output of `DBModel._buildSelectSQL`, dialect-
 * rendered. Passing the projection through `select`/`tableName` options keeps the
 * model generic (no per-shape subclass). PERTURBING v1 `_buildSelectSQL` MOVES this.
 */
function v1Select(
  dialect: Dialect,
  tableName: string,
  selectCol: string,
  conditions: Record<string, unknown>,
  options: Record<string, unknown> = {},
): Rendered {
  const built = (makeSelectModel(dialect, tableName, selectCol) as any).v1Select(conditions, {
    tableName, select: selectCol, ...options,
  });
  return { sql: renderPlaceholders(built.sql, dialect), params: built.params };
}

/** A DBModel subclass that captures each write statement `_update`/`_delete` would execute. */
function makeWriteModel(driver: Dialect): { Model: typeof DBModel; captures: Rendered[] } {
  const captures: Rendered[] = [];
  class Base extends DBModel {
    static getDriverType(): Dialect { return driver; }
    // Writes normally require a live transaction; the golden captures SQL only.
    protected static _checkWriteAllowed(): void {}
    // `_update`/`_delete` call `this._execute(sql, params, key)`, `_count` `this.execute(sql, params)` (which runs
    // `_execute`) — record instead of running.
    // Return a single `{ count: 0 }` row so `_count` (which reads `rows[0].count`) survives the
    // capture; `_update`/`_delete` map over `rows` (a `{count}` row is harmless — we assert on SQL).
    static _execute(sql: any, params?: any): any {
      captures.push({ sql: sql as string, params: (params ?? []) as unknown[] });
      return Promise.resolve({ rows: [{ count: 0 }], rowCount: 1 });
    }
  }
  class Users extends Base {
    protected static TABLE_NAME = 'users';
    protected static SELECT_COLUMN = '*';
  }
  return { Model: Users as unknown as typeof DBModel, captures };
}

// @verifies COND-3, MODEL-2
describe('B. SELECT tail — LIMIT inline, OFFSET bound, FOR UPDATE, GROUP BY', () => {
  for (const dialect of dialects) {
    it(`[${dialect}] SELECT + GROUP BY + ORDER + LIMIT + OFFSET + FOR UPDATE`, () => {
      // Golden = the DIRECT output of v1 `DBModel._buildSelectSQL` (not compileSelect against
      // itself). Perturbing v1 (e.g. FOR UPDATE → FOR UPDATE NOWAIT) MOVES this golden.
      const golden = v1Select(dialect, 'posts', '*', { status: 'active' }, {
        group: 'author_id', order: 'created_at DESC', limit: 10, offset: 5, forUpdate: true,
      });
      const got = render(
        compileSelect({
          dialect,
          tableName: 'posts',
          conditions: { status: 'active' },
          group: 'author_id',
          order: 'created_at DESC',
          limit: 10,
          offset: { bind: 5 },
          forUpdate: true,
        }),
        dialect
      );
      expect(got.sql).toBe(golden.sql);
      expect(got.params).toEqual(golden.params);
    });

    it(`[${dialect}] grouped aggregate SELECT (GROUP BY + COUNT projection) — byte-matches v1 (R3 live vector head)`, () => {
      // The exact SELECT the R3 GroupByAuthor live vector authors: a grouped aggregate over the
      // `select` + `group` SELECT_PORTS. Golden = DIRECT v1 `_buildSelectSQL` output.
      const golden = v1Select(dialect, 'posts', 'author_id, COUNT(*) as n', {}, {
        group: 'author_id', order: 'author_id ASC',
      });
      const got = render(
        compileSelect({ dialect, tableName: 'posts', select: 'author_id, COUNT(*) as n', group: 'author_id', order: 'author_id ASC' }),
        dialect,
      );
      expect(got.sql).toBe(golden.sql);
      expect(got.params).toEqual(golden.params);
    });
  }

  // NEGATIVE (golden-from-originals): perturbing v1 `_buildSelectSQL` MUST move a golden. Proven
  // structurally here — the golden is DERIVED from `_buildSelectSQL`, so a change to the FOR UPDATE
  // / LIMIT / OFFSET tail text in the v1 source changes `v1Select(...)` and the assertion fails.
  it('negative: v1 _buildSelectSQL tail text drives the golden (not v2-v2)', () => {
    const dialect: Dialect = 'postgres';
    // Same shape, different tail options → different v1 output. If the golden were a v2-v2 constant
    // (compileSelect vs itself) it would be insensitive to the v1 method; here it tracks v1 exactly.
    const withForUpdate = v1Select(dialect, 'posts', '*', {}, { limit: 10, forUpdate: true }).sql;
    const withoutForUpdate = v1Select(dialect, 'posts', '*', {}, { limit: 10 }).sql;
    expect(withForUpdate).not.toBe(withoutForUpdate);
    expect(withForUpdate.endsWith(' FOR UPDATE')).toBe(true);
    // And v2 compileSelect reproduces the v1 FOR UPDATE tail byte-for-byte.
    expect(render(compileSelect({ dialect, tableName: 'posts', limit: 10, forUpdate: true }), dialect).sql)
      .toBe(withForUpdate);
  });
});

// @verifies COND-3
describe('B. hand-roll removal — LIMIT/OFFSET tail v1-sourced (#47 item 5)', () => {
  // The retired ports/IR-based `compileSelectNode` (part of the removed authoring pipeline) used to
  // source its ` LIMIT `/` OFFSET ` KEYWORD text from the ORIGINAL `compileSelect` (v1 `_buildSelectSQL`)
  // rather than hand-rolling it. `compileSelectNode` is removed with no replacement; the SAME claim is
  // reasserted directly against `compileSelect` — the SSoT compiler `compileSelectNode` itself delegated
  // to — driving v1 for the golden exactly as before (byte-for-byte: v1 writes
  // LIMIT into the text and binds OFFSET, and so does `compileSelect` with a bound offset).
  for (const dialect of dialects) {
    it(`[${dialect}] Select LIMIT/OFFSET keyword text == v1 _buildSelectSQL`, () => {
      // Golden DRIVES v1 `_buildSelectSQL` directly (perturbing its tail text, or its count, moves the golden).
      const golden = v1Select(dialect, 'posts', 'id', {}, { limit: 10, offset: 5 });
      const got = render(compileSelect({ dialect, tableName: 'posts', select: 'id', limit: 10, offset: { bind: 5 } }), dialect);
      expect([got.sql, got.params]).toEqual([golden.sql, golden.params]);
      expect(golden).toEqual({ sql: `SELECT id FROM posts LIMIT 10 OFFSET ${dialect === 'postgres' ? '$1' : '?'}`, params: [5] });
    });
  }
});

// @verifies CRUD-1
describe('B. COUNT — makeSQL byte-matches v1 DBModel._count head (#47 item 2)', () => {
  // The v1 `_count` (src/DBModel.ts) assembles `SELECT COUNT(*) as count FROM <t>` + a
  // `DBConditions`-built ` WHERE <clause>` and hands it to `execute`. The SCP `Count` leaf compiles
  // its head through `compileSelect` (projection `COUNT(*) as count`) + the SAME `DBConditions` WHERE
  // path. Golden = the REAL `_count` statement CAPTURED from `execute` (drives v1, not v2-v2): perturb
  // v1's `SELECT COUNT(*) as count FROM …` head text and this golden MOVES.
  /** Drive the REAL v1 `_count` and return the captured statement, dialect-rendered. */
  async function v1CountHead(dialect: Dialect, conditions: Record<string, unknown>): Promise<Rendered> {
    const { Model, captures } = makeWriteModel(dialect);
    class Posts extends (Model as any) { protected static TABLE_NAME = 'posts'; }
    captures.length = 0;
    await (Posts as any)._count(conditions, {});
    expect(captures.length).toBe(1);
    return { sql: renderPlaceholders(captures[0].sql, dialect), params: captures[0].params };
  }
  for (const dialect of dialects) {
    it(`[${dialect}] COUNT(*) + WHERE — head byte-matches v1 _count`, async () => {
      // v1 golden: the REAL `_count` statement (head + DBConditions WHERE) captured from `execute`.
      const golden = await v1CountHead(dialect, { author_id: 7 });

      // SCP: the Count leaf's head is `compileSelect` with the `COUNT(*) as count` projection (the
      // exact call compileSelectNode makes) + the DBConditions WHERE fragment.
      const formatter = dialect === 'postgres' ? pgFmt : undefined;
      const head = compileSelect({ dialect, tableName: 'posts', select: 'COUNT(*) as count' });
      const wparams: unknown[] = [];
      const wsql = new DBConditions({ author_id: 7 }).compile(wparams, formatter);
      const got = render({ sql: `${head.sql} WHERE ${wsql}`, params: [...head.params, ...wparams] }, dialect);
      expect(got.sql).toBe(golden.sql);
      expect(got.params).toEqual(golden.params);
    });
  }

  // NEGATIVE (golden-from-originals): the golden is the CAPTURED v1 `_count` head, so it tracks the v1
  // source. Perturbing the SCP head projection away from v1's `COUNT(*) as count` breaks the match.
  it('negative: SCP head that diverges from v1 _count head FAILS the match', async () => {
    const dialect: Dialect = 'postgres';
    const golden = await v1CountHead(dialect, { author_id: 7 });
    expect(golden.sql.startsWith('SELECT COUNT(*) as count FROM posts')).toBe(true);
    // A head projection that is NOT v1's `COUNT(*) as count` (e.g. `COUNT(id)`) must not match.
    const badHead = compileSelect({ dialect, tableName: 'posts', select: 'COUNT(id) as count' });
    const wparams: unknown[] = [];
    const wsql = new DBConditions({ author_id: 7 }).compile(wparams, pgFmt);
    const bad = render({ sql: `${badHead.sql} WHERE ${wsql}`, params: [...badHead.params, ...wparams] }, dialect);
    expect(bad.sql).not.toBe(golden.sql);
  });
});

// ===========================================================================
// C. Relations — golden = LazyRelationContext ACTUAL output (captured).
// ===========================================================================
// @verifies REL-1-1, REL-3
describe('C. Relations — makeSQL byte-matches LazyRelation (all shapes, all dialects)', () => {
  const TUPLES = {
    mysql: '(tenant_id, post_id) IN ((?, ?), (?, ?))',
    sqlite: "(tenant_id, post_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))",
  };

  function makeModels(driver: Dialect) {
    const captures: Rendered[] = [];
    class Base extends DBModel {
      static getDriverType(): Dialect {
        return driver;
      }
      static async query(sql: string, params: unknown[]): Promise<any[]> {
        captures.push({ sql, params });
        return [];
      }
    }
    class Post extends Base {
      protected static TABLE_NAME = 'posts';
      protected static SELECT_COLUMN = '*';
      id?: number;
      tenant_id?: number;
      author_id?: number;
    }
    class User extends Base {
      protected static TABLE_NAME = 'users';
      protected static SELECT_COLUMN = '*';
      id?: number;
    }
    class Comment extends Base {
      protected static TABLE_NAME = 'comments';
      protected static SELECT_COLUMN = '*';
      id?: number;
      post_id?: number;
      tenant_id?: number;
    }
    return { captures, Post, User, Comment };
  }

  async function captureRelation(
    driver: Dialect,
    Source: typeof DBModel,
    records: DBModel[],
    relType: 'belongsTo' | 'hasMany' | 'hasOne',
    config: any,
    captures: Rendered[]
  ): Promise<Rendered> {
    const ctx = new LazyRelationContext(Source as any, records as any);
    captures.length = 0;
    await (ctx as any).getRelation(records[0], relType, config);
    expect(captures.length).toBe(1);
    return { sql: renderPlaceholders(captures[0].sql, driver), params: captures[0].params };
  }

  for (const dialect of dialects) {
    it(`[${dialect}] single-key belongsTo unlimited`, async () => {
      const { captures, Post, User } = makeModels(dialect);
      const posts = [
        Object.assign(new Post(), { id: 1, author_id: 10 }),
        Object.assign(new Post(), { id: 2, author_id: 11 }),
        Object.assign(new Post(), { id: 3, author_id: 10 }),
      ];
      const golden = await captureRelation(
        dialect,
        Post as any,
        posts as any,
        'belongsTo',
        { targetClass: User, targetKey: 'id', sourceKey: 'author_id', relationName: 'author' },
        captures
      );
      const got = render(
        compileSingleKeyUnlimited({ dialect, tableName: 'users', targetKey: 'id', values: [10, 11], sqlCastMap: new Map([['id', 'int']]) }),
        dialect
      );
      expect(got).toEqual(golden);
    });

    it(`[${dialect}] single-key hasMany unlimited + ORDER + where-filter`, async () => {
      const { captures, Post, Comment } = makeModels(dialect);
      const posts = [Object.assign(new Post(), { id: 1 }), Object.assign(new Post(), { id: 2 })];
      const golden = await captureRelation(
        dialect,
        Post as any,
        posts as any,
        'hasMany',
        {
          targetClass: Comment,
          targetKey: 'post_id',
          sourceKey: 'id',
          order: 'created_at DESC',
          conditions: { status: 'published' },
          relationName: 'comments',
        },
        captures
      );
      const got = render(
        compileSingleKeyUnlimited({
          dialect,
          tableName: 'comments',
          targetKey: 'post_id',
          values: [1, 2],
          sqlCastMap: new Map([['post_id', 'int']]),
          order: 'created_at DESC',
          conditions: { status: 'published' },
        }),
        dialect
      );
      expect(got).toEqual(golden);
    });

    it(`[${dialect}] single-key hasMany + per-parent LIMIT`, async () => {
      const { captures, Post, Comment } = makeModels(dialect);
      const posts = [Object.assign(new Post(), { id: 1 }), Object.assign(new Post(), { id: 2 })];
      const golden = await captureRelation(
        dialect,
        Post as any,
        posts as any,
        'hasMany',
        { targetClass: Comment, targetKey: 'post_id', sourceKey: 'id', limit: 5, order: 'created_at DESC', relationName: 'c5' },
        captures
      );
      const got = render(
        compileSingleKeyLimited({
          dialect,
          tableName: 'comments',
          targetKey: 'post_id',
          values: [1, 2],
          sqlCastMap: new Map([['post_id', 'int']]),
          limit: 5,
          order: 'created_at DESC',
        }),
        dialect
      );
      expect(got).toEqual(golden);
    });

    it(`[${dialect}] composite-key hasMany unlimited`, async () => {
      const { captures, Post, Comment } = makeModels(dialect);
      const posts = [
        Object.assign(new Post(), { id: 1, tenant_id: 100 }),
        Object.assign(new Post(), { id: 2, tenant_id: 100 }),
      ];
      const golden = await captureRelation(
        dialect,
        Post as any,
        posts as any,
        'hasMany',
        {
          targetClass: Comment,
          targetKeys: ['tenant_id', 'post_id'],
          sourceKeys: ['tenant_id', 'id'],
          relationName: 'cc',
        },
        captures
      );
      expect(golden).toEqual({
        postgres: {
          sql: 'SELECT comments.* FROM comments JOIN unnest($1::int[], $2::int[]) AS _unnest_comments(_unnest_comments_tenant_id, _unnest_comments_post_id) ON comments.tenant_id = _unnest_comments._unnest_comments_tenant_id AND comments.post_id = _unnest_comments._unnest_comments_post_id',
          params: [[100, 100], [1, 2]],
        },
        mysql: { sql: `SELECT * FROM comments WHERE ${TUPLES.mysql}`, params: [100, 1, 100, 2] },
        sqlite: { sql: `SELECT * FROM comments WHERE ${TUPLES.sqlite}`, params: ['[[100,1],[100,2]]'] },
      }[dialect]);
    });

    it(`[${dialect}] composite-key hasMany + per-parent LIMIT`, async () => {
      const { captures, Post, Comment } = makeModels(dialect);
      const posts = [
        Object.assign(new Post(), { id: 1, tenant_id: 100 }),
        Object.assign(new Post(), { id: 2, tenant_id: 100 }),
      ];
      const golden = await captureRelation(
        dialect,
        Post as any,
        posts as any,
        'hasMany',
        {
          targetClass: Comment,
          targetKeys: ['tenant_id', 'post_id'],
          sourceKeys: ['tenant_id', 'id'],
          limit: 3,
          order: 'created_at DESC',
          relationName: 'ccl',
        },
        captures
      );
      const ranked = (tuples: string, params: unknown[]): Rendered => ({
        sql: `WITH ranked AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY tenant_id, post_id ORDER BY created_at DESC) AS _lm_rn FROM comments WHERE ${tuples}) SELECT * FROM ranked WHERE _lm_rn <= 3`,
        params,
      });
      expect(golden).toEqual({
        postgres: {
          sql: 'SELECT comments.* FROM unnest($1::int[], $2::int[]) AS _keys(key0, key1) CROSS JOIN LATERAL (SELECT * FROM comments WHERE comments.tenant_id = _keys.key0 AND comments.post_id = _keys.key1 ORDER BY created_at DESC LIMIT 3) comments',
          params: [[100, 100], [1, 2]],
        },
        mysql: ranked(TUPLES.mysql, [100, 1, 100, 2]),
        sqlite: ranked(TUPLES.sqlite, ['[[100,1],[100,2]]']),
      }[dialect]);
    });
  }
});

// @verifies REL-1-1
describe('C. Composite STATIC relation form (#47 item 1) — a text that does not depend on the number of keys', () => {
  // The STATIC composite op (compileCompositeKeyStaticUnlimited) is length-INDEPENDENT so the op.sql
  // is fixed. SQLite takes the key set as ONE array of tuples (json_each), MySQL as a list and PG as an array of each
  // column, of its declared type: the statement of DBModel. The forms are proven live
  // (ScpDialect / EmitterEndToEnd integration).
  it('[postgres] the static composite JOIN binds an array of each key column, cast per declared column', () => {
    const node = compileCompositeKeyStaticUnlimited({
      dialect: 'postgres',
      tableName: 'comments',
      select: 'tenant_id, post_id',
      targetKeys: ['tenant_id', 'post_id'],
      keyTypes: ['INTEGER', 'BIGINT'],
    });
    // Every declared integer width is bc's one `int` (i64), so both arrays cast to `bigint[]`.
    expect(renderPlaceholders(assembleMakeSQL(node).sql, 'postgres')).toBe(
      'SELECT tenant_id, post_id FROM comments JOIN unnest($1::bigint[], $2::bigint[]) AS _unnest_comments(_unnest_comments_tenant_id, _unnest_comments_post_id) ' +
        'ON comments.tenant_id = _unnest_comments._unnest_comments_tenant_id AND comments.post_id = _unnest_comments._unnest_comments_post_id',
    );
    expect(node.params).toEqual([PLACEHOLDER_KEYS, PLACEHOLDER_KEYS]); // one param for each column
  });

  it('[postgres] a composite batch without the declared key types is a LOUD compile error', () => {
    expect(() =>
      compileCompositeKeyStaticUnlimited({
        dialect: 'postgres',
        tableName: 'comments',
        select: 'tenant_id, post_id',
        targetKeys: ['tenant_id', 'post_id'],
      }),
    ).toThrow(/the type of the key 'tenant_id' of 'comments' is not declared/);
  });

});

// @verifies REL-1-1, SQL-2
describe('C. MySQL: a relation of the generated code takes a list for each key column', () => {
  const posts = { dialect: 'mysql', tableName: 'posts', select: 'id, author_id', targetKey: 'author_id', values: PLACEHOLDER_KEYS, order: 'id ASC' } as const;
  const comments = { dialect: 'mysql', tableName: 'comments', select: 'body', targetKeys: ['tenant_id', 'post_id'], order: 'id ASC' } as const;

  it('one key: a value stands once for each of the list, as its type is read', () => {
    for (const [keyType, place] of [['BIGINT', '?'], ['VARCHAR(20)', '?'], [undefined, '?'], ['BYTEA', 'UNHEX(?)']] as const) {
      const got = render(compileSingleKeyUnlimited({ ...posts, ...(keyType === undefined ? {} : { keyType }), conditions: { status: 'live' } }), 'mysql');
      expect(got.sql).toBe(`SELECT id, author_id FROM posts WHERE author_id IN (/*[*/${place}/*]*/) AND status = ? ORDER BY id ASC`);
      expect(got.params).toEqual([PLACEHOLDER_KEYS, 'live']);
      expect(isResendableStatement(laidOut(LIST_MARK + got.sql, [['1', '2'], 'live']).sql)).toBe(true);
    }
  });

  it('several keys: a `?` of a tuple each', () => {
    const got = render(compileCompositeKeyStaticUnlimited({ ...comments, targetKeys: [...comments.targetKeys], keyTypes: ['INTEGER', 'TEXT'] }), 'mysql');
    expect(got.sql).toBe("SELECT body FROM comments WHERE (tenant_id, post_id) IN (SELECT c0, JSON_UNQUOTE(c1) FROM JSON_TABLE(JSON_ARRAY(/*[*/JSON_ARRAY(?, ?)/*]*/), '$[*]' COLUMNS(c0 DECIMAL(65,30) PATH '$[0]', c1 JSON PATH '$[1]')) _lm_keys) ORDER BY id ASC");
    expect(got.params).toEqual([PLACEHOLDER_KEYS, PLACEHOLDER_KEYS]);
    expect(isResendableStatement(laidOut(LIST_MARK + got.sql, [[1, 2], ['1', '2']]).sql)).toBe(true);
  });
});

// ===========================================================================
// C. Composite STATIC per-parent-LIMIT relation form (#47 LAST completeness gap).
//
// The STATIC composite-limited op (compileCompositeKeyStaticLimited) is length-INDEPENDENT so the
// op.sql is fixed: the per-parent window is LATERAL on PG, over the arrays of the key columns, and ROW_NUMBER on
// MySQL, over a list of each, and SQLite, over ONE JSON array of tuples. The forms are proven live
// (ScpDialect / EmitterEndToEnd integration).
// ===========================================================================
// @verifies REL-1-1, REL-3
describe('C. Composite STATIC per-parent-LIMIT relation form (#47 last gap)', () => {
  const keys = ['tenant_id', 'doc_id'];
  const sel = 'tenant_id, doc_id, rev';

  it('[postgres] static composite-LIMITED is a LATERAL window over the arrays of the key columns', () => {
    const node = compileCompositeKeyStaticLimited({
      dialect: 'postgres', tableName: 'revs', select: sel,
      targetKeys: keys, limit: 2, order: 'rev ASC', keyTypes: ['INTEGER', 'INTEGER'],
    });
    const sql = renderPlaceholders(assembleMakeSQL(node).sql, 'postgres');
    expect(sql).toContain('CROSS JOIN LATERAL (SELECT tenant_id, doc_id, rev FROM revs WHERE revs.tenant_id = _keys.key0 AND revs.doc_id = _keys.key1 ORDER BY rev ASC LIMIT 2) revs');
    expect(sql).toContain('FROM unnest($1::bigint[], $2::bigint[]) AS _keys(key0, key1)');
    expect(node.params).toEqual([PLACEHOLDER_KEYS, PLACEHOLDER_KEYS]); // one param for each column (the cap is inlined)
  });

  for (const dialect of ['mysql', 'sqlite'] as const) {
    it(`[${dialect}] static composite-LIMITED is a ROW_NUMBER window over the predicate of the keys`, () => {
      const got = render(
        compileCompositeKeyStaticLimited({
          dialect, tableName: 'revs', select: sel,
          targetKeys: keys, limit: 2, order: 'rev ASC',
        }),
        dialect,
      );
      expect(got.sql).toContain('ROW_NUMBER() OVER (PARTITION BY tenant_id, doc_id ORDER BY rev ASC) AS _lm_rn');
      expect(got.sql).toContain('SELECT tenant_id, doc_id, rev FROM ranked WHERE _lm_rn <= 2');
      const predicate = dialect === 'mysql'
        ? "(tenant_id, doc_id) IN (SELECT c0, c1 FROM JSON_TABLE(JSON_ARRAY(/*[*/JSON_ARRAY(?, ?)/*]*/), '$[*]' COLUMNS(c0 JSON PATH '$[0]', c1 JSON PATH '$[1]')) _lm_keys)"
        : `(tenant_id, doc_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))`;
      expect(got.sql).toContain(predicate);
      // The keys are ONE list of tuples on SQLite, and a list for each column on MySQL: the text does not depend on their number.
      expect(got.params).toEqual(dialect === 'mysql' ? [PLACEHOLDER_KEYS, PLACEHOLDER_KEYS] : [PLACEHOLDER_KEYS]);
    });
  }

});

// ===========================================================================
// D. compileSelect renders V1-SOURCED SQL for the WHERE primitives / SELECT_PORTS (V0 R2–R6).
//
// These used to assert the AUTHORING→bundle path (`emitRead(...)` → `publishBehaviors` lowers the WHERE
// into the read leaf's static sql — `renderPrimaryRead` renders it) reproduces the ORIGINAL builder
// output. That authoring surface (`SemanticBehavior`/`emitRead`/`publishBehaviors`, the WHERE-sugar
// `whereBetween`/`whereLike`/`whereILike`/`whereCast`/`whereDynamic`/`whereImmediate`/`whereTupleIn`/
// `whereInSubquery`/`whereExists`/`whereEq`) is REMOVED with no replacement. Every construct here is
// still reachable directly through `compileSelect`'s `conditions`/`join`/`cte`/`group`/`append`/
// `forUpdate` fields (`compileSelect` is the SAME SSoT compiler the retired authoring path's `Select`
// leaf itself delegated to for the ports), so each golden is kept by driving `compileSelect` directly
// instead of through the authoring round-trip. Nothing is compared v2-to-v2: each golden still drives
// the v1 builder directly (`DBConditions`/`dbCast`/`dbDynamic`/`dbImmediate`/`dbTupleIn`/`DBSubquery`/
// `DBExists` for WHERE; `compileSelect`=`_buildSelectSQL` for the ports), on every dialect where the
// text differs. This still covers R2 (subquery/EXISTS), R3-remainder (BETWEEN/LIKE/ILIKE/cast/
// dynamic/immediate/tuple-IN + FOR UPDATE), R4 (CTE), R5 (JOIN), R6 (append/HAVING).
// ===========================================================================
// @verifies COND-8, COND-5, COND-2, CRUD-9
describe('D. compileSelect renders V1-SOURCED SQL for the WHERE primitives / SELECT_PORTS (V0 R2–R6, all dialects)', () => {
  /** v1 golden: a bare SELECT head + a DBConditions-built WHERE (the exact v1 assembly). */
  function v1Where(cond: ConditionObject, dialect: Dialect, table = 'posts', cols = 'id'): Rendered {
    const params: unknown[] = [];
    // The v1 dialect cast formatter: PG applies `?::type`; MySQL/SQLite drop the cast (identity) —
    // this is `formatterFor(dialect)`, the SAME gating the live compile passes. (`undefined` would
    // fall to DBValues' DEFAULT formatter, which ALWAYS casts — wrong for MySQL/SQLite dbCast.)
    const formatter = dialect === 'postgres' ? pgFmt : (ph: string) => ph;
    const where = new DBConditions(cond).compile(params, formatter);
    return { sql: renderPlaceholders(`SELECT ${cols} FROM ${table} WHERE ${where}`, dialect), params };
  }
  /** The `compileSelect` rendering for a bare `table`/`cols` projection + `conditions` WHERE. */
  function selectWhere(conditions: ConditionObject, dialect: Dialect, table = 'posts', cols = 'id'): Rendered {
    return render(compileSelect({ dialect, tableName: table, select: cols, conditions }), dialect);
  }

  for (const dialect of dialects) {
    it(`[${dialect}] BETWEEN — compileSelect byte-matches v1 custom-op`, () => {
      expect(selectWhere({ 'age BETWEEN ? AND ?': [18, 65] }, dialect)).toEqual(v1Where({ 'age BETWEEN ? AND ?': [18, 65] }, dialect));
    });
    it(`[${dialect}] LIKE / ILIKE — compileSelect byte-matches v1 custom-op`, () => {
      expect(selectWhere({ 'name LIKE ?': '%x%' }, dialect)).toEqual(v1Where({ 'name LIKE ?': '%x%' }, dialect));
      expect(selectWhere({ 'name ILIKE ?': '%x%' }, dialect)).toEqual(v1Where({ 'name ILIKE ?': '%x%' }, dialect));
    });
    it(`[${dialect}] dbCast (dialect-gated ::uuid) — compileSelect byte-matches v1 dbCast`, () => {
      expect(selectWhere({ id: dbCast('u1', 'uuid') }, dialect)).toEqual(v1Where({ id: dbCast('u1', 'uuid') }, dialect));
    });
    it(`[${dialect}] dbDynamic fn(?) — compileSelect byte-matches v1 dbDynamic`, () => {
      expect(selectWhere({ search: dbDynamic("to_tsvector('en', ?)", ['hello']) }, dialect)).toEqual(v1Where({ search: dbDynamic("to_tsvector('en', ?)", ['hello']) }, dialect));
    });
    it(`[${dialect}] dbImmediate NOW() — compileSelect byte-matches v1 dbImmediate`, () => {
      expect(selectWhere({ created_at: dbImmediate('NOW()') }, dialect)).toEqual(v1Where({ created_at: dbImmediate('NOW()') }, dialect));
    });
    it(`[${dialect}] IN(subquery) / NOT IN(subquery) — compileSelect byte-matches v1 DBSubquery`, () => {
      const sub = new DBSubquery(
        [{ columnName: 'id', tableName: 'users' }], 'orders',
        [{ columnName: 'user_id', tableName: 'orders' }],
        [{ column: { columnName: 'status', tableName: 'orders' }, value: 'paid' }], 'IN',
      );
      expect(selectWhere({ __subquery__: sub }, dialect, 'users')).toEqual(v1Where({ __subquery__: sub }, dialect, 'users'));
      const notIn = new DBSubquery(
        [{ columnName: 'id', tableName: 'users' }], 'banned',
        [{ columnName: 'user_id', tableName: 'banned' }], [], 'NOT IN',
      );
      expect(selectWhere({ __subquery__: notIn }, dialect, 'users')).toEqual(v1Where({ __subquery__: notIn }, dialect, 'users'));
    });
    it(`[${dialect}] EXISTS / NOT EXISTS — compileSelect byte-matches v1 DBExists`, () => {
      for (const not of [false, true]) {
        const ex = new DBExists('orders', [{ column: { columnName: 'user_id', tableName: 'orders' }, value: parentRef({ columnName: 'id', tableName: 'users' }) }], not);
        expect(selectWhere({ __exists__: ex }, dialect, 'users')).toEqual(v1Where({ __exists__: ex }, dialect, 'users'));
      }
    });
    it(`[${dialect}] FOR UPDATE port — compileSelect byte-matches v1 _buildSelectSQL`, () => {
      // Golden DRIVES the REAL v1 `DBModel._buildSelectSQL` (not compileSelect against itself).
      // Perturbing v1's ` FOR UPDATE` tail (e.g. → ` FOR UPDATE NOWAIT`) MOVES this golden.
      const v1 = v1Select(dialect, 'posts', 'id', { id: 5 }, { forUpdate: true });
      const got = render(compileSelect({ dialect, tableName: 'posts', select: 'id', conditions: { id: 5 }, forUpdate: true }), dialect);
      expect(got.sql).toBe(v1.sql);
    });
    it(`[${dialect}] FOR SHARE port — compileSelect byte-matches v1 _buildSelectSQL (#132)`, () => {
      // The SHARE row lock rides the SAME `lockTail` aggregation point as FOR UPDATE, so the v1
      // imperative builder and `compileSelect` render one identical tail (there is no second impl).
      const v1 = v1Select(dialect, 'posts', 'id', { id: 5 }, { forShare: true });
      const got = render(compileSelect({ dialect, tableName: 'posts', select: 'id', conditions: { id: 5 }, forShare: true }), dialect);
      expect(v1.sql.endsWith(' FOR SHARE')).toBe(dialect !== 'sqlite'); // where the lock is a statement of its own
      expect(got.sql).toBe(v1.sql);
    });
    it(`[${dialect}] the two row locks are mutually exclusive (loud reject, no silent precedence)`, () => {
      // SQL has no "lock the same rows exclusively AND shared" form, so asking for both is a hard
      // error in BOTH builders — never a silent winner (a caller that asked to SHARE must not lock
      // exclusively). Same aggregation point ⇒ the same rejection text on both paths.
      expect(() => compileSelect({ dialect, tableName: 'posts', forUpdate: true, forShare: true })).toThrow(/mutually exclusive/);
      expect(() => v1Select(dialect, 'posts', 'id', {}, { forUpdate: true, forShare: true })).toThrow(/mutually exclusive/);
    });
    it(`[${dialect}] append (HAVING) port — compileSelect byte-matches v1 _buildSelectSQL`, () => {
      const v1 = v1Select(dialect, 'posts', 'author_id, COUNT(*) as n', {}, { group: 'author_id', append: 'HAVING COUNT(*) > 1' });
      const got = render(compileSelect({ dialect, tableName: 'posts', select: 'author_id, COUNT(*) as n', group: 'author_id', append: 'HAVING COUNT(*) > 1' }), dialect);
      expect(got.sql).toBe(v1.sql);
    });
    it(`[${dialect}] JOIN port — compileSelect byte-matches v1 _buildSelectSQL`, () => {
      const v1 = v1Select(dialect, 'posts', 'posts.id, users.name', {}, { join: 'JOIN users ON users.id = posts.author_id' });
      const got = render(compileSelect({ dialect, tableName: 'posts', select: 'posts.id, users.name', join: 'JOIN users ON users.id = posts.author_id' }), dialect);
      expect(got.sql).toBe(v1.sql);
    });
    it(`[${dialect}] CTE port (+params) — compileSelect byte-matches v1 _buildSelectSQL`, () => {
      const v1 = v1Select(dialect, 'recent', 'id', {}, { cte: { name: 'recent', sql: 'SELECT id FROM posts WHERE status = ?', params: ['live'] } });
      const got = render(compileSelect({ dialect, tableName: 'recent', select: 'id', cte: { name: 'recent', sql: 'SELECT id FROM posts WHERE status = ?', params: ['live'] } }), dialect);
      expect(got.sql).toBe(v1.sql);
      expect(got.params).toEqual(['live']);
    });
  }

  // NEGATIVE (golden-from-originals): perturb the v1 dbCast type and the golden moves — proving the
  // assertion is pinned to the ORIGINAL dbCast text, not a self-fulfilling v2 constant.
  it('negative: perturbing the v1 dbCast type moves the golden (not v2-v2)', () => {
    const uuid = v1Where({ id: dbCast('u1', 'uuid') }, 'postgres').sql;
    const jsonb = v1Where({ id: dbCast('u1', 'jsonb') }, 'postgres').sql;
    expect(jsonb).not.toBe(uuid);
    expect(selectWhere({ id: dbCast('u1', 'uuid') }, 'postgres').sql).toBe(uuid);
  });

  // NEGATIVE (golden-from-originals, #47 Finding A): perturbing v1 `_buildSelectSQL`'s FOR UPDATE tail
  // MOVES the scaffold-port golden. If the golden were compileSelect-vs-itself (v2-v2) it would be
  // insensitive to the v1 method. The v1-driven golden tracks v1's exact ` FOR UPDATE` tail text.
  it('negative: v1 _buildSelectSQL FOR UPDATE tail drives the scaffold-port golden (not v2-v2)', () => {
    const withFu = v1Select('postgres', 'posts', 'id', { id: 5 }, { forUpdate: true }).sql;
    const withoutFu = v1Select('postgres', 'posts', 'id', { id: 5 }, {}).sql;
    expect(withFu).not.toBe(withoutFu);
    expect(withFu.endsWith(' FOR UPDATE')).toBe(true);
    const got = render(compileSelect({ dialect: 'postgres', tableName: 'posts', select: 'id', conditions: { id: 5 }, forUpdate: true }), 'postgres');
    expect(got.sql).toBe(withFu);
  });
});

// ---------------------------------------------------------------------------
// H1 (re-audit) — the SINGLE-ROW tx-write path must emit the PG per-column
// `?::<sqlCast>` cast, byte-identical to v1 `PostgresSqlBuilder.buildInsert`
// (INSERT) and `DBModel._update` (UPDATE). The tx-write compile (`compileWriteNode`)
// previously took NO dialect and emitted a bare `?`, silently dropping the cast — a
// real v1 divergence for jsonb/uuid/int[] columns. These goldens DRIVE the ORIGINAL
// v1 builder / formatter so a v1 regression MOVES the golden (golden-from-originals),
// pinning the fix so the latent bug cannot recur.
// ---------------------------------------------------------------------------
// @verifies COND-8, CRUD-4-1
describe('H1. single-row tx-write per-column PG cast — byte-matches v1 (all 3 dialects)', () => {
  // A representative cast column set: jsonb (object payload), uuid (string key), int[] (array).
  // `timestamp`/`date` are DELIBERATELY excluded from the cast (v1 skips them — pg serializes Date).
  const castMap = new Map<string, string>([
    ['payload', 'jsonb'],
    ['ext_id', 'uuid'],
    ['tags', 'int[]'],
    ['created_at', 'timestamp'], // present but MUST be skipped (bare ?), matching v1
  ]);
  // Insert columns are CANONICAL (alphabetical) sorted by the tx-write compile (matches _insert).
  const insertCols = ['created_at', 'ext_id', 'name', 'payload', 'tags'].sort();
  const insertRow: Record<string, unknown> = {
    created_at: '2020-01-01T00:00:00Z',
    ext_id: 'a1b2',
    name: 'doc',
    payload: { k: 1 },
    tags: [7, 8],
  };

  // The authored write node carrying `sqlCast.<field>` ports (the additive bundle-shape extension).
  const insertPorts: Record<string, unknown> = { table: 'docs', returning: 'id', pk: 'id', autoInc: 'id' };
  for (const c of insertCols) insertPorts[`values.${c}`] = { ref: [c] };
  for (const [c, t] of castMap) if (insertCols.includes(c)) insertPorts[`sqlCast.${c}`] = t;

  for (const dialect of dialects) {
    it(`[${dialect}] tx-write single INSERT emits v1 buildInsert cast text (byte-match)`, () => {
      // GOLDEN = the REAL v1 `PostgresSqlBuilder.buildInsert` (single-record VALUES path) — the exact
      // per-column `?::<sqlCast>` v1 sends. Driving the ORIGINAL builder makes this golden-from-originals.
      const golden = render(
        builderOf[dialect].buildInsert({
          tableName: 'docs',
          columns: insertCols,
          records: [insertRow],
          rawRecords: [insertRow],
          sqlCastMap: castMap,
          returning: 'id',
        }),
        dialect
      );
      const op = compileWriteNode({ id: 'ins', component: 'Insert', ports: insertPorts } as never, dialect);
      const got = { sql: renderPlaceholders(op.sql, dialect) };
      // The tx-write compile serializes the payload object to JSON at the driver boundary; compare the
      // SQL TEXT byte-for-byte (the cast placeholders) — the SQL is where H1 diverged.
      expect(got.sql).toBe(golden.sql);
      if (dialect === 'postgres') {
        // PG: jsonb/uuid/int[] carry the cast; timestamp is SKIPPED (bare $N); name (no cast) bare $N.
        expect(got.sql).toContain('::jsonb');
        expect(got.sql).toContain('::uuid');
        expect(got.sql).toContain('::int[]');
        expect(got.sql).not.toContain('created_at::'); // timestamp cast skipped (v1)
      } else {
        // MySQL/SQLite: NO cast leaks — every value is a bare `?` (v1's cast formatter is identity).
        expect(got.sql).not.toContain('::');
      }
    });

    it(`[${dialect}] tx-write single UPDATE emits v1 _update SET cast text (byte-match)`, () => {
      // GOLDEN = the v1 `DBModel._update` SET-clause built with the SAME dialect cast formatter v1 uses
      // (src/DBModel.ts:1058-1063: `formatter('?', sqlCast)`, skip timestamp/date) + `DBConditions` WHERE.
      const setVals: Record<string, unknown> = { name: 'doc', payload: { k: 1 }, ext_id: 'a1b2', created_at: '2020' };
      const formatter = dialect === 'postgres' ? pgFmt : undefined;
      const params: unknown[] = [];
      const setClauses: string[] = [];
      for (const [col, val] of Object.entries(setVals)) {
        params.push(val);
        const sqlCast = castMap.get(col);
        if (sqlCast && formatter && sqlCast !== 'timestamp' && sqlCast !== 'date') setClauses.push(`${col} = ${formatter('?', sqlCast)}`);
        else setClauses.push(`${col} = ?`);
      }
      const where = new DBConditions({ id: 5 }).compile(params, formatter);
      const goldenSql = renderPlaceholders(`UPDATE docs SET ${setClauses.join(', ')} WHERE ${where}${dialect === 'mysql' ? '' : ' RETURNING id'}`, dialect);

      const updPorts: Record<string, unknown> = {
        table: 'docs',
        where: { id: 5 },
        returning: 'id',
        pk: 'id',
      };
      for (const c of Object.keys(setVals)) updPorts[`set.${c}`] = { ref: [c] };
      for (const [c, t] of castMap) if (c in setVals) updPorts[`sqlCast.${c}`] = t;
      const op = compileWriteNode({ id: 'upd', component: 'Update', ports: updPorts } as never, dialect);
      const got = { sql: renderPlaceholders(op.sql, dialect) };
      expect(got.sql).toBe(goldenSql);
      if (dialect === 'postgres') {
        expect(got.sql).toContain('payload = $2::jsonb');
        expect(got.sql).toContain('ext_id = $3::uuid');
        expect(got.sql).toContain('created_at = $4 WHERE'); // timestamp SKIPPED → bare $4
      } else {
        expect(got.sql).not.toContain('::');
      }
    });
  }

  // NEGATIVE (golden-from-originals): perturb the v1 builder's cast type and the golden MOVES — proving
  // the tx-write assertion is pinned to the ORIGINAL v1 cast text, not a self-fulfilling v2 constant.
  it('negative: perturbing the v1 buildInsert sqlCast type moves the golden (not v2-v2)', () => {
    const asJsonb = render(builderOf.postgres.buildInsert({ tableName: 'docs', columns: ['payload'], records: [{ payload: { k: 1 } }], rawRecords: [{ payload: { k: 1 } }], sqlCastMap: new Map([['payload', 'jsonb']]) }), 'postgres').sql;
    const asText = render(builderOf.postgres.buildInsert({ tableName: 'docs', columns: ['payload'], records: [{ payload: { k: 1 } }], rawRecords: [{ payload: { k: 1 } }], sqlCastMap: new Map([['payload', 'text']]) }), 'postgres').sql;
    expect(asJsonb).not.toBe(asText); // the v1 builder's cast type genuinely drives the golden
    const op = compileWriteNode({ id: 'n', component: 'Insert', ports: { table: 'docs', 'values.payload': { ref: ['payload'] }, 'sqlCast.payload': 'jsonb' } } as never, 'postgres');
    expect(renderPlaceholders(op.sql, 'postgres')).toBe(asJsonb);
    expect(renderPlaceholders(op.sql, 'postgres')).not.toBe(asText);
  });

  // The OLD bug (bare `?`, no cast) must NOT reappear: on PG a cast column WITHOUT the fix would render
  // `?` instead of `?::jsonb`. Assert the fixed compile diverges from a hypothetical no-cast render.
  it('regression: the sqlCast port changes the PG placeholder (a bare-? render would be wrong)', () => {
    const withCast = compileWriteNode({ id: 'w', component: 'Insert', ports: { table: 'docs', 'values.payload': { ref: ['payload'] }, 'sqlCast.payload': 'jsonb' } } as never, 'postgres');
    const noCast = compileWriteNode({ id: 'w', component: 'Insert', ports: { table: 'docs', 'values.payload': { ref: ['payload'] } } } as never, 'postgres');
    const a = renderPlaceholders(withCast.sql, 'postgres');
    const b = renderPlaceholders(noCast.sql, 'postgres');
    expect(a).toContain('::jsonb');
    expect(b).not.toContain('::');
    expect(a).not.toBe(b);
  });

  // #130: MySQL has no RETURNING. How the keys of the rows are known follows from what the write is and the declared key.
  describe('#130 the keys a MySQL write returns', () => {
    const TYPES: Record<string, string> = { id: 'BIGINT', order_id: 'BIGINT', line_no: 'INT', code: 'VARCHAR(9)', price: 'DECIMAL(10,2)', title: 'TEXT' };
    const node = (component: string, ports: Record<string, unknown>) => compileWriteNode({ id: 'w', component, ports: { table: 't', returning: ports.pk, ...ports } } as never, 'mysql', (_t, c) => TYPES[c]);
    const none = { idColumn: '', before: null, after: null, anchorSql: '', counted: false, skipsDuplicate: false, duplicates: null };
    const v = (...columns: string[]) => Object.fromEntries(columns.map((c) => [`values.${c}`, `$${c}`]));

    it.each([
      ['an AUTO_INCREMENT key: the insert id', { ...v('title'), pk: 'id', autoInc: 'id' }, 'INSERT INTO t (title) VALUES (?)', { plan: { ...none, idColumn: 'id' }, given: [] }],
      ['a key the call gives: that', { ...v('code', 'title'), pk: 'code' }, 'INSERT INTO t (code, title) VALUES (?, ?)', { plan: null, given: ['code'] }],
      ['a composite one', { ...v('order_id', 'line_no'), pk: 'order_id,line_no' }, 'INSERT INTO t (line_no, order_id) VALUES (?, ?)', { plan: null, given: ['order_id', 'line_no'] }],
      ['one MySQL may write another way: read by it', { ...v('price'), pk: 'price' }, 'INSERT INTO t (price) VALUES (?)', { plan: { ...none, after: { sql: 'SELECT price FROM t WHERE price = ?', params: ['$price'], tail: ' ORDER BY price' }, counted: true }, given: [] }],
      ['an upsert by another key: read by that', { ...v('code'), pk: 'id', autoInc: 'id', onConflict: 'code' }, 'INSERT INTO t (code) VALUES (?) ON DUPLICATE KEY UPDATE code = VALUES(code)', { plan: { ...none, after: { sql: 'SELECT id FROM t WHERE code = ?', params: ['$code'], tail: ' ORDER BY id' } }, given: [] }],
      ['an upsert by the key', { ...v('id', 'title'), pk: 'id', autoInc: 'id', onConflict: 'id' }, 'INSERT INTO t (id, title) VALUES (?, ?) ON DUPLICATE KEY UPDATE id = VALUES(id), title = VALUES(title)', { plan: { ...none, idColumn: 'id' }, given: [], idOrGiven: true }],
      ['an insert-or-ignore: a plain INSERT', { ...v('code'), pk: 'code', onConflict: 'code', onConflictAction: 'ignore' }, 'INSERT INTO t (code) VALUES (?)', { plan: { ...none, skipsDuplicate: true }, given: ['code'] }],
    ])('of a create, %s', (_what, ports, sql, keys) => {
      const op = node('Insert', ports);
      expect([op.sql, op.keys]).toEqual([sql, keys]);
    });

    it('of an update and a delete: read, and locked, before', () => {
      const before = { sql: 'SELECT id FROM t WHERE title = ?', params: ['a'], tail: ' ORDER BY id FOR UPDATE' };
      const update = node('Update', { 'set.title': 'b', where: { title: 'a' }, pk: 'id' });
      expect([update.sql, keysOfWhole(update)?.plan]).toEqual(['UPDATE t SET title = ? WHERE title = ?', { ...none, before }]);
      const del = node('Delete', { where: { title: 'a' }, pk: 'id' });
      expect([del.sql, keysOfWhole(del)?.plan]).toEqual(['DELETE FROM t WHERE title = ?', { ...none, before, counted: true }]);
    });

    it('takes the type of a passthrough key as not known', () => {
      const typed = (component: string, ports: Record<string, unknown>) => compileWriteNode({ id: 'w', component, ports: { table: 't', returning: 'code', pk: 'code', ...ports } } as never, 'mysql', (_t, c) => TYPES[c], new Set(['code']));
      expect(typed('Insert', v('code')).keys).toMatchObject({ plan: { after: { sql: 'SELECT code FROM t WHERE code = ?' } }, given: [] });
      const scope = (): { sql: string; params: unknown[] } => ({ sql: 'u.archived = ?', params: [0] });
      expect(() => typed('Update', { batch: 'true', 'key.title': { ref: ['title'] }, 'set.code': { ref: ['code'] }, scope })).toThrow('MySQL cannot return the primary key of an update that changes it');
    });

    it('fails where they cannot be known', () => {
      expect(() => node('Insert', { ...v('title'), pk: 'code' })).toThrow("'code' needs a value");
      expect(() => node('Insert', { ...v('title'), pk: 'id', autoInc: 'id', onConflict: 'code' })).toThrow("'code' needs a value");
      expect(() => node('Update', { 'set.id': 1, where: { id: 2 }, pk: 'id' })).toThrow('MySQL cannot return the primary key of an update that changes it');
      expect(() => node('Insert', { ...v('title'), pk: 'id', autoInc: 'id', returning: 'id, title' })).toThrow('returns the primary key');
    });
  });
});
