/**
 * WS6 (#26) SCP dialect integration — the compiled Postgres + MySQL SQL executes correctly
 * against REAL dockerized Postgres + MySQL, and yields RESULT PARITY with v1 direct execution
 * on the same dialect.
 *
 * This is the WS where docker genuinely applies (the SCP TS runtime seam is synchronous SQLite;
 * PG/MySQL are async). It proves BOTH #26 AC clauses that need a live DB:
 *   (a) the SCP-compiled dialect SQL (Backend Compile → render → `?`→`$N` for PG) executes on the
 *       real DB across CRUD + relations + write-tx;
 *   (b) result parity — the SCP path returns the same rows / leaves the same DB state as v1
 *       direct execution of the equivalent v1-SqlBuilder / v1-condition SQL on the SAME dialect.
 *
 * The SCP path renders + executes through the CURRENT shipped makeSQL runtime — reads via
 * `compileSelect` + the `query` leaf (the op-independent leaf transport), writes of many rows through
 * the decorated model,
 * relation batches via `compileRelationOp` + its render (resolving the #46 deferred PG array cast
 * from the real keys). No mock, no hand-written SQL for the SCP side. The v1 side calls the REAL v1
 * SqlBuilders / DBConditions / `inferPgArrayType` (not hand-written expectations — avoids the WS3
 * faked-parity pattern).
 *
 * Run in-container via the compose `test-integration` service (TEST_DB_HOST=postgres /
 * TEST_MYSQL_HOST=mysql on the internal network), or locally with published ports + env.
 */

import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import mysql from 'mysql2/promise';
import { DBConditions } from '../../src/DBConditions';
import { type AsyncExecutionContext, type AsyncConnection } from '../../src/scp';
import { compileWriteNode, renderPlaceholders } from '../../src/scp/makesql';
import { compileRelationOp, type RelationOp } from '../../src/scp/relation';
import { laidOut, LIST_MARK } from '../../src/scp/makesql/value-lists';
import { MiddlewareChain } from '../../src/scp/exec-context';
import { compileSelect, encodeJsonArrayParam, type SelectDesc, type Dialect as MakeSQLDialect } from '../../src/scp/makesql';
import { leafHandlersAsync, PooledAsyncContext, pgConnectionPool } from '../../src/scp';
import { generatedModule } from '../helpers/generated-module';
import { model, column } from '../../src/decorators';
import { DBModel, closeAllPools, type ColumnsOf } from '../../src';
import { mysqlConfig, pgConfig, sqliteConfig } from '../helpers/setup';
import { AS_GIVEN } from '../helpers/leaf-rows';

// ── Connection config (env-driven; matches docker-compose.test.yml) ────────────

const PG = {
  host: process.env.TEST_DB_HOST || 'localhost',
  port: parseInt(process.env.TEST_DB_PORT || '5433', 10),
  database: process.env.TEST_DB_NAME || 'testdb',
  user: process.env.TEST_DB_USER || 'testuser',
  password: process.env.TEST_DB_PASSWORD || 'testpass',
};
const MY = {
  host: process.env.TEST_MYSQL_HOST || 'localhost',
  port: parseInt(process.env.TEST_MYSQL_PORT || '3307', 10),
  database: process.env.TEST_MYSQL_DB || 'testdb',
  user: process.env.TEST_MYSQL_USER || 'testuser',
  password: process.env.TEST_MYSQL_PASSWORD || 'testpass',
  allowPublicKeyRetrieval: true, // MySQL 8 default auth without TLS, against the local test server only
};

// ── Isolated table namespace (fix #37) ─────────────────────────────────────────
// This file owns dedicated `scp_posts` / `scp_users` tables that it seeds and tears
// down itself (see beforeAll/afterAll). This is TRUE data isolation from the shared
// `posts`/`users` seed that other integration files (e.g. Mysql.test.ts) wipe and
// reseed in their own beforeEach — under the single shared MySQL `testdb`, running
// all integration files together previously let that reseed clobber the base seed
// this file depended on, tripping the "rows exist" assertions. Mirrors WS7g's
// per-namespace live-DB isolation (scp_* databases). Same normative render/compile
// path and the same v1 builders/DBConditions — only the table identifiers change.
const T_POSTS = 'scp_posts';
const T_USERS = 'scp_users';
// #46 item 4: a `typed` table with a BIGINT / TEXT / BOOL / TIMESTAMP / NUMERIC key column each, for
// the all-element-types no-cast `= ANY($1)` IN-list live coverage on real PG + MySQL (TS leg).
const T_TYPED = 'scp_typed';
const TYPED_BIG_TS = [5000000001, 5000000002, 5000000003] as const;
const TYPED_TS_TS = ['2026-01-01 00:00:00', '2026-02-01 00:00:00', '2026-03-01 00:00:00'] as const;
// #47 item 1: composite-key relation tables — (tenant_id, doc_id) docs, (tenant_id, uid) users.
const T_DOCS2 = 'scp_docs2';
const T_USERS2 = 'scp_users2';
const T_REVS = 'scp_revs';
// Fixed UUIDs for the #46 uuid IN-list coverage (posts 1/2/3).
const POST_GUIDS = [
  '11111111-1111-1111-1111-111111111111',
  '22222222-2222-2222-2222-222222222222',
  '33333333-3333-3333-3333-333333333333',
];

/** The generated methods of `./authored/in-lists`. */
interface InListApi {
  byIds(i: { ids: number[] }): Promise<Row[]>;
  byGuids(i: { guids: string[] }): Promise<Row[]>;
  byBig(i: { keys: unknown[] }): Promise<Row[]>;
  byTxt(i: { keys: unknown[] }): Promise<Row[]>;
  byFlag(i: { keys: unknown[] }): Promise<Row[]>;
  byTs(i: { keys: unknown[] }): Promise<Row[]>;
  byAmt(i: { keys: unknown[] }): Promise<Row[]>;
}

// ── The authored reads (SelectDesc builders, driven ONLY by the real `compileSelect` compiler) ──
//
// `SelectDesc.conditions` takes a `ConditionObject`. A plain-array condition (`{ id: [...] }`) is ONE param on every
// dialect: `= ANY($1)` on PG, the `JSON_TABLE` / `json_each` form on MySQL / SQLite (`listFormatter`, `json-array.ts`).

function byUserDesc(dialect: MakeSQLDialect, userId: number): SelectDesc {
  return { dialect, tableName: T_POSTS, select: 'id, user_id, title, view_count', conditions: { user_id: userId }, order: 'id ASC' };
}

/** #132 — the same read under a ROW LOCK (` FOR UPDATE` / ` FOR SHARE`), for the live lock legs. */
function lockedByUserDesc(dialect: MakeSQLDialect, userId: number, lock: 'forUpdate' | 'forShare'): SelectDesc {
  return { ...byUserDesc(dialect, userId), [lock]: true };
}

function byIdsDesc(dialect: MakeSQLDialect, ids: number[]): SelectDesc {
  return { dialect, tableName: T_POSTS, select: 'id, title', conditions: { id: ids }, order: 'id ASC' };
}

// #46 item 4 (MySQL leg only — see the deletion note below): the single-JSON IN-list binds every PG
// element type live through `T_TYPED`'s bigint/text/bool/timestamp/numeric key columns. The columns'
// DECLARED types ride along (as the lowering passes a model's), so MySQL reads each key element as its
// column's type (#376).
function byTypedDesc(dialect: MakeSQLDialect, col: string, keys: unknown[]): SelectDesc {
  return {
    dialect,
    tableName: T_TYPED,
    select: 'label',
    conditions: { [col]: keys },
    columnTypes: { big: 'BIGINT', txt: 'TEXT', flag: 'BOOLEAN', ts: 'TIMESTAMP', amt: 'NUMERIC(10,2)', label: 'TEXT' },
    order: 'label ASC',
  };
}

// #47 item 5 — the WHERE assembly (AND/OR group) + LIMIT/OFFSET tail, driven from v1's
// DBConditions/compileSelect (not a v2 hand-roll). An OR group over two eq members + a LIMIT+OFFSET.
function pageDesc(dialect: MakeSQLDialect, userId: number, otherId: number, offset: number): SelectDesc {
  return {
    dialect,
    tableName: T_POSTS,
    select: 'id, user_id, title',
    conditions: { __or__: [{ user_id: userId }, { user_id: otherId }] },
    order: 'id ASC',
    limit: 2,
    offset,
  };
}

// count() (#47 item 2 — v1 `DBModel._count`): `SELECT COUNT(*) as count FROM t[ WHERE …]`.
function countAllDesc(dialect: MakeSQLDialect): SelectDesc {
  return { dialect, tableName: T_POSTS, select: 'COUNT(*) as count' };
}
function countByUserDesc(dialect: MakeSQLDialect, userId: number): SelectDesc {
  return { dialect, tableName: T_POSTS, select: 'COUNT(*) as count', conditions: { user_id: userId } };
}

// ── Async driver seams: render a compiled op (with dialect) + execute on the real DB ──

type Row = Record<string, unknown>;

async function pgQuery(pool: Pool, sql: string, params: unknown[]): Promise<Row[]> {
  const res = await pool.query(sql, params);
  return res.rows as Row[];
}

async function myQuery(conn: mysql.Connection, sql: string, params: unknown[]): Promise<Row[]> {
  const [rows] = await conn.query(sql, params);
  return Array.isArray(rows) ? (rows as Row[]) : [];
}

/**
 * Adapt a raw async `query(sql, params)` function to the {@link AsyncExecutionContext} seam
 * `leafHandlersAsync` (`../../src/scp/leaves`) needs to run a compiled read — a THIN environment
 * adapter (no SQL, no compile), exactly what a `LeafContext`/`AsyncLeafContext` is: the boundary
 * injection point, never a second compiler. `withConnection` is unused for a plain (non-tx) read.
 */
function asyncCtx(queryFn: (sql: string, params: unknown[]) => Promise<Row[]>): AsyncExecutionContext {
  const conn: AsyncConnection = {
    execute: (sql, params) => queryFn(sql, [...params]),
    async run(sql, params) {
      const rows = await queryFn(sql, [...params]);
      return { changes: rows.length, lastInsertRowid: 0 };
    },
  };
  const ctx: AsyncExecutionContext = { connectionFor: () => conn, middleware: new MiddlewareChain(), withConnection: () => ctx, inTransaction: () => false };
  return ctx;
}

/**
 * Compile a read with the REAL `compileSelect` SSoT compiler and execute it through the REAL
 * op-independent `query` leaf transport — the SAME two-step pipeline the removed
 * `whereEq`/`whereIn` recorder sugar drove internally (compile → the ONE SQL transport). Also
 * renders the dialect placeholder form (`renderPlaceholders`) for the SQL-shape assertions.
 */
async function scpSelect(desc: SelectDesc, execAsync: AsyncExecutionContext): Promise<{ rows: Row[]; renderedSql: string }> {
  const compiled = compileSelect(desc);
  const rows = (await leafHandlersAsync({ execAsync, dialect: desc.dialect }).query(compiled.sql, compiled.params, '', '', 0, 0, null, ...AS_GIVEN)) as Row[];
  return { rows, renderedSql: renderPlaceholders(compiled.sql, desc.dialect) };
}

/** A relation batch op's SQL, its placeholders in the dialect's form. */
function renderRelationSql(op: RelationOp): string {
  return renderPlaceholders(op.sql, op.dialect);
}

/**
 * Render + bind a COMPOSITE relation op for a set of parent key tuples (#47 item 1): `?`→`$N`, then bind a list for each key
 * column, which MySQL takes as a parameter for each value, or the ONE JSON array of tuples of SQLite (#159). Returns `{ sql, params }` for direct pool
 * execution. The composite key set carries no deferred PG cast: its key rows are cast from the
 * DECLARED column types at compile.
 */
function renderCompositeRelation(op: RelationOp, tuples: readonly unknown[][]): { sql: string; params: unknown[] } {
  if (op.dialect === 'sqlite') return { sql: op.sql, params: [JSON.stringify(tuples)] };
  const lists = op.targetKeys!.map((_, i) => tuples.map((t) => t[i]));
  return op.dialect === 'mysql' ? laidOut(LIST_MARK + op.sql, lists) : { sql: renderPlaceholders(op.sql, op.dialect), params: lists };
}

/** The composite fixtures' declared column types — what a model's `static columns` supplies. */
const COMPOSITE_COLUMNS: Record<string, Record<string, string>> = {
  [T_USERS2]: { tenant_id: 'INTEGER', uid: 'INTEGER', name: 'TEXT' },
  [T_DOCS2]: { tenant_id: 'INTEGER', doc_id: 'INTEGER', owner_id: 'INTEGER', title: 'TEXT' },
  [T_REVS]: { tenant_id: 'INTEGER', doc_id: 'INTEGER', rev: 'TEXT' },
};
const compositeColumnType = (table: string, column: string): string => {
  const t = COMPOSITE_COLUMNS[table]?.[column];
  if (t === undefined) throw new Error(`no declared column ${table}.${column}`);
  return t;
};

// ── Test lifecycle: connect, add the derive column, clean state ────────────────

let pgPool: Pool | null = null;
let myConn: mysql.Connection | null = null;

beforeAll(async () => {
  try {
    pgPool = new Pool(PG);
    await pgPool.query('SELECT 1');
    // Own, isolated tables (fix #37) — drop-then-create so the seed is deterministic
    // regardless of what other integration files did to the shared `posts`/`users`.
    await pgPool.query(`DROP TABLE IF EXISTS ${T_POSTS} CASCADE`);
    await pgPool.query(`DROP TABLE IF EXISTS ${T_USERS} CASCADE`);
    await pgPool.query(`
      CREATE TABLE ${T_USERS} (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL
      )`);
    await pgPool.query(`
      CREATE TABLE ${T_POSTS} (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES ${T_USERS}(id),
        title VARCHAR(255) NOT NULL,
        content TEXT,
        view_count INTEGER NOT NULL DEFAULT 0,
        guid UUID
      )`);
    // Deterministic seed: users id 1,2; posts id 1,2 (user 1) and id 3 (user 2)
    // — matches the parity fixtures (user_id=1 present, id IN (1,3) present). `guid` is a UUID
    // column (#46 uuid IN-list coverage): posts 1/2/3 carry the three POST_GUIDS values.
    await pgPool.query(`INSERT INTO ${T_USERS} (id, name) VALUES (1, 'Alice'), (2, 'Bob')`);
    await pgPool.query(`SELECT setval('${T_USERS}_id_seq', 2)`);
    await pgPool.query(`INSERT INTO ${T_POSTS} (id, user_id, title, content, view_count, guid) VALUES
      (1, 1, 'First Post', 'Hello World!', 100, '${POST_GUIDS[0]}'),
      (2, 1, 'Second Post', 'Another post', 0, '${POST_GUIDS[1]}'),
      (3, 2, 'Bob''s Post', 'Content here', 50, '${POST_GUIDS[2]}')`);
    await pgPool.query(`SELECT setval('${T_POSTS}_id_seq', 3)`);
    // #46 item 4: the typed IN-list table (bigint/text/bool/timestamp/numeric key columns).
    await pgPool.query(`DROP TABLE IF EXISTS ${T_TYPED} CASCADE`);
    await pgPool.query(`
      CREATE TABLE ${T_TYPED} (
        big BIGINT PRIMARY KEY, txt TEXT NOT NULL, flag BOOLEAN NOT NULL,
        ts TIMESTAMP NOT NULL, amt NUMERIC(10,2) NOT NULL, label TEXT NOT NULL
      )`);
    await pgPool.query(`INSERT INTO ${T_TYPED} VALUES
      (${TYPED_BIG_TS[0]}, 'alpha', TRUE,  '${TYPED_TS_TS[0]}', 10.50, 'A'),
      (${TYPED_BIG_TS[1]}, 'beta',  FALSE, '${TYPED_TS_TS[1]}', 20.25, 'B'),
      (${TYPED_BIG_TS[2]}, 'gamma', TRUE,  '${TYPED_TS_TS[2]}', 30.75, 'C')`);
    // #47 item 1: composite-key relation tables — two tenants share uid/doc_id (100 / 10).
    await pgPool.query(`DROP TABLE IF EXISTS ${T_DOCS2}`);
    await pgPool.query(`DROP TABLE IF EXISTS ${T_USERS2}`);
    await pgPool.query(`DROP TABLE IF EXISTS ${T_REVS}`);
    await pgPool.query(`CREATE TABLE ${T_USERS2} (tenant_id INT, uid INT, name TEXT, PRIMARY KEY (tenant_id, uid))`);
    await pgPool.query(`CREATE TABLE ${T_DOCS2} (tenant_id INT, doc_id INT, owner_id INT, title TEXT, PRIMARY KEY (tenant_id, doc_id))`);
    await pgPool.query(`CREATE TABLE ${T_REVS} (tenant_id INT, doc_id INT, rev TEXT, PRIMARY KEY (tenant_id, doc_id, rev))`);
    await pgPool.query(`INSERT INTO ${T_USERS2} VALUES (1,100,'Ada'),(1,101,'Alan'),(2,100,'Bob')`);
    await pgPool.query(`INSERT INTO ${T_DOCS2} VALUES (1,10,100,'Doc A1'),(1,11,101,'Doc B1'),(2,10,100,'Doc A2')`);
    await pgPool.query(`INSERT INTO ${T_REVS} VALUES (1,10,'r1'),(1,10,'r2'),(1,11,'r3'),(2,10,'r9')`);
  } catch (e) {
    throw new Error(`Postgres is required for WS6 integration but is not reachable at ${PG.host}:${PG.port} — ${(e as Error).message}`);
  }
  try {
    myConn = await mysql.createConnection({ ...MY, multipleStatements: false });
    await myConn.query('SELECT 1');
    await myConn.query(`DROP TABLE IF EXISTS ${T_POSTS}`);
    await myConn.query(`DROP TABLE IF EXISTS ${T_USERS}`);
    await myConn.query(`
      CREATE TABLE ${T_USERS} (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(255) NOT NULL
      )`);
    await myConn.query(`
      CREATE TABLE ${T_POSTS} (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        title VARCHAR(255) NOT NULL,
        content TEXT,
        view_count INT NOT NULL DEFAULT 0,
        FOREIGN KEY (user_id) REFERENCES ${T_USERS}(id)
      )`);
    await myConn.query(`INSERT INTO ${T_USERS} (id, name) VALUES (1, 'Alice'), (2, 'Bob')`);
    await myConn.query(`INSERT INTO ${T_POSTS} (id, user_id, title, content, view_count) VALUES
      (1, 1, 'First Post', 'Hello World!', 100),
      (2, 1, 'Second Post', 'Another post', 0),
      (3, 2, 'Bob''s Post', 'Content here', 50)`);
    // #46 item 4: the typed IN-list table (MySQL types; flag as TINYINT(1), ts DATETIME, amt DECIMAL).
    await myConn.query(`DROP TABLE IF EXISTS ${T_TYPED}`);
    await myConn.query(`
      CREATE TABLE ${T_TYPED} (
        big BIGINT PRIMARY KEY, txt VARCHAR(255) NOT NULL, flag TINYINT(1) NOT NULL,
        ts DATETIME NOT NULL, amt DECIMAL(10,2) NOT NULL, label VARCHAR(255) NOT NULL
      )`);
    await myConn.query(`INSERT INTO ${T_TYPED} VALUES
      (${TYPED_BIG_TS[0]}, 'alpha', 1, '${TYPED_TS_TS[0]}', 10.50, 'A'),
      (${TYPED_BIG_TS[1]}, 'beta',  0, '${TYPED_TS_TS[1]}', 20.25, 'B'),
      (${TYPED_BIG_TS[2]}, 'gamma', 1, '${TYPED_TS_TS[2]}', 30.75, 'C')`);
    // #47 item 1: composite-key relation tables (MySQL types).
    await myConn.query(`DROP TABLE IF EXISTS ${T_DOCS2}`);
    await myConn.query(`DROP TABLE IF EXISTS ${T_USERS2}`);
    await myConn.query(`DROP TABLE IF EXISTS ${T_REVS}`);
    await myConn.query(`CREATE TABLE ${T_USERS2} (tenant_id INT, uid INT, name VARCHAR(255), PRIMARY KEY (tenant_id, uid))`);
    await myConn.query(`CREATE TABLE ${T_DOCS2} (tenant_id INT, doc_id INT, owner_id INT, title VARCHAR(255), PRIMARY KEY (tenant_id, doc_id))`);
    await myConn.query(`CREATE TABLE ${T_REVS} (tenant_id INT, doc_id INT, rev VARCHAR(255), PRIMARY KEY (tenant_id, doc_id, rev))`);
    await myConn.query(`INSERT INTO ${T_USERS2} VALUES (1,100,'Ada'),(1,101,'Alan'),(2,100,'Bob')`);
    await myConn.query(`INSERT INTO ${T_DOCS2} VALUES (1,10,100,'Doc A1'),(1,11,101,'Doc B1'),(2,10,100,'Doc A2')`);
    await myConn.query(`INSERT INTO ${T_REVS} VALUES (1,10,'r1'),(1,10,'r2'),(1,11,'r3'),(2,10,'r9')`);
  } catch (e) {
    throw new Error(`MySQL is required for WS6 integration but is not reachable at ${MY.host}:${MY.port} — ${(e as Error).message}`);
  }
});

afterAll(async () => {
  await closeAllPools();
  // Tear down our isolated tables so no residue leaks to other files/runs.
  try {
    if (pgPool) {
      await pgPool.query(`DROP TABLE IF EXISTS ${T_TYPED} CASCADE`);
      await pgPool.query(`DROP TABLE IF EXISTS ${T_DOCS2} CASCADE`);
      await pgPool.query(`DROP TABLE IF EXISTS ${T_USERS2} CASCADE`);
      await pgPool.query(`DROP TABLE IF EXISTS ${T_REVS} CASCADE`);
      await pgPool.query(`DROP TABLE IF EXISTS ${T_POSTS} CASCADE`);
      await pgPool.query(`DROP TABLE IF EXISTS ${T_USERS} CASCADE`);
    }
  } catch {
    /* best-effort cleanup */
  }
  try {
    if (myConn) {
      await myConn.query(`DROP TABLE IF EXISTS ${T_TYPED}`);
      await myConn.query(`DROP TABLE IF EXISTS ${T_DOCS2}`);
      await myConn.query(`DROP TABLE IF EXISTS ${T_USERS2}`);
      await myConn.query(`DROP TABLE IF EXISTS ${T_REVS}`);
      await myConn.query(`DROP TABLE IF EXISTS ${T_POSTS}`);
      await myConn.query(`DROP TABLE IF EXISTS ${T_USERS}`);
    }
  } catch {
    /* best-effort cleanup */
  }
  if (pgPool) await pgPool.end();
  if (myConn) await myConn.end();
});

// ── Postgres ───────────────────────────────────────────────────────────────────

// @verifies GEN-2, SQL-2, REL-1-1
describe('WS6 integration — Postgres: SCP-compiled SQL executes + parity with v1 direct execution', () => {
  const execAsync = () => asyncCtx((sql, params) => pgQuery(pgPool!, sql, params));

  it('SELECT by user_id: SCP rows == v1 direct execution (`$N` placeholders on real PG)', async () => {
    // Assert the emitted PG SQL (`$N`) via the real render axis, then execute via the real async
    // runtime (compileSelect + the query leaf).
    const { rows: scpRows, renderedSql } = await scpSelect(byUserDesc('postgres', 1), execAsync());
    expect(renderedSql).toBe(`SELECT id, user_id, title, view_count FROM ${T_POSTS} WHERE user_id = $1 ORDER BY id ASC`);

    // v1 direct execution: build the equivalent WHERE via v1 DBConditions, convert `?`→`$N`.
    const v1Params: unknown[] = [];
    const v1Where = new DBConditions({ user_id: 1 }).compile(v1Params);
    let i = 0;
    const v1Sql = `SELECT id, user_id, title, view_count FROM ${T_POSTS} WHERE ${v1Where} ORDER BY id ASC`.replace(/\?/g, () => `$${++i}`);
    const v1Rows = await pgQuery(pgPool!, v1Sql, v1Params);

    expect(scpRows).toEqual(v1Rows);
    expect(scpRows.length).toBeGreaterThan(0);
    for (const r of scpRows) expect(r.user_id).toBe(1);
  });

  it('#132 row locks: ` FOR UPDATE` and ` FOR SHARE` both EXECUTE on real PG; rows unchanged', async () => {
    // The locking clause is orthogonal to the row RESULT: the same read under either lock returns the
    // unlocked rows. What is proven LIVE is that PostgreSQL PARSES + EXECUTES both tails (a wrong
    // keyword — e.g. MySQL 5.x's `LOCK IN SHARE MODE` — errors out here).
    const plain = await scpSelect(byUserDesc('postgres', 1), execAsync());
    for (const [lock, tail] of [['forUpdate', 'FOR UPDATE'], ['forShare', 'FOR SHARE']] as const) {
      const { rows, renderedSql } = await scpSelect(lockedByUserDesc('postgres', 1, lock), execAsync());
      expect(renderedSql).toBe(
        `SELECT id, user_id, title, view_count FROM ${T_POSTS} WHERE user_id = $1 ORDER BY id ASC ${tail}`,
      );
      expect(rows).toEqual(plain.rows);
    }
    expect(plain.rows.length).toBeGreaterThan(0);
  });

  // ── #153 / #46 — the PG primary-read no-cast `= ANY($1)` IN-list, restored on the EMITTER ──────
  //
  // A condition with a list lowers to the dialect's value-length-INDEPENDENT membership form
  // (`inListPredicate`): on PostgreSQL `col = ANY(?)` with NO element-type cast. The cast is what
  // broke: `inferPgArrayType` sees only the values, so an EMPTY int list infers `text[]` (→ `integer
  // = text`) and a uuid list is indistinguishable from text (→ `uuid = text`). With no cast PG infers
  // the array type FROM THE COLUMN, which is right for every element type — proven live below on
  // int / uuid / bigint / text / bool / timestamp / numeric, empty lists included.
  //
  // The path under test is the REAL one end-to-end: `User.find([[User.id, ids]])` → `lowerBehaviors` →
  // `bc generate` → `bindJsonAsync(leafHandlersAsync)` → this live Postgres.
  describe('#46 no-cast `= ANY($1)` IN-list — the method → bc generate → live PG', () => {
    let emittedIn: string;
    let q: InListApi;

    beforeAll(async () => {
      const generated = await generatedModule<InListApi>({ source: resolve(__dirname, 'authored/in-lists.ts'), behavior: 'InLists', dialect: 'postgres' });
      emittedIn = generated.source;
      const execAsyncCtx = new PooledAsyncContext(pgConnectionPool(pgPool as never));
      q = generated.module.bindJsonAsync(leafHandlersAsync({ execAsync: execAsyncCtx, dialect: 'postgres' }));
    }, 120_000);

    it('SELECT IN-list on an INT column: no-cast `= ANY(?)` — #46; PG infers int[]; SCP rows == v1', async () => {
      expect(emittedIn).toContain(`SELECT id, title FROM ${T_POSTS} WHERE id = ANY(?) ORDER BY id ASC`);
      expect(emittedIn).not.toContain('::text[]');
      const scpRows = await q.byIds({ ids: [1, 3] });
      expect(scpRows.map((r) => Number(r.id))).toEqual([1, 3]);

      // v1 RESULT parity: v1's IN-list expanded to `id IN ($1, $2)` (DBConditions). Same rows.
      const v1Params: unknown[] = [];
      const v1Where = new DBConditions({ id: [1, 3] }).compile(v1Params);
      let i = 0;
      const v1Sql = `SELECT id, title FROM ${T_POSTS} WHERE ${v1Where} ORDER BY id ASC`.replace(/\?/g, () => `$${++i}`);
      const v1Rows = await pgQuery(pgPool!, v1Sql, v1Params);
      // Same ROWS. The SCP read materializes an integer to behavior-contracts' `int` (a JS bigint);
      // this raw comparison query does not go through that materializer, so the ids are compared by
      // value rather than by JS type.
      const byValue = (rows: Record<string, unknown>[]) =>
        rows.map((r) => ({ ...r, id: String(r.id) }));
      expect(byValue(scpRows as Record<string, unknown>[])).toEqual(byValue(v1Rows));
    });

    it('SELECT IN-list EMPTY int array: `= ANY(?)` with [] → ZERO rows, no error — #46; == v1 `1 = 0`', async () => {
      // The blocker the cast caused: `inferPgArrayType([])` = `text[]` → `integer = text` at PLAN time.
      expect(await q.byIds({ ids: [] })).toEqual([]);
    });

    it('SELECT IN-list on a UUID column (non-empty): `= ANY(?)` → PG infers uuid[]; correct rows — #46', async () => {
      expect(emittedIn).toContain(`SELECT id, guid FROM ${T_POSTS} WHERE guid = ANY(?) ORDER BY id ASC`);
      const scpRows = await q.byGuids({ guids: [POST_GUIDS[0], POST_GUIDS[2]] });
      expect(scpRows.map((r) => Number(r.id))).toEqual([1, 3]);
      expect(scpRows.map((r) => String(r.guid))).toEqual([POST_GUIDS[0], POST_GUIDS[2]]);
    });

    it('SELECT IN-list EMPTY uuid array: `= ANY(?)` with [] → ZERO rows, no error — #46', async () => {
      expect(await q.byGuids({ guids: [] })).toEqual([]);
    });

    // #46 item 4 — every PG element type binds live through the no-cast `= ANY(?)` IN-list. Each case
    // selects the stable `label`, so `[A,C]` is the dialect-invariant expected result; the test proves
    // the ARRAY BINDING of bigint / text / bool / timestamp / numeric through `pg`.
    const pgTypeCases: { entry: keyof InListApi & string; col: string; keys: unknown[] }[] = [
      { entry: 'byBig', col: 'big', keys: [TYPED_BIG_TS[0], TYPED_BIG_TS[2]] },
      { entry: 'byTxt', col: 'txt', keys: ['alpha', 'gamma'] },
      { entry: 'byFlag', col: 'flag', keys: [true] },
      { entry: 'byTs', col: 'ts', keys: [TYPED_TS_TS[0], TYPED_TS_TS[2]] },
      { entry: 'byAmt', col: 'amt', keys: ['10.50', '30.75'] },
    ];
    for (const c of pgTypeCases) {
      it(`SELECT IN-list on a ${c.col} column: no-cast \`= ANY(?)\` binds live — #46 item 4`, async () => {
        expect(emittedIn).toContain(`SELECT label FROM ${T_TYPED} WHERE ${c.col} = ANY(?) ORDER BY label ASC`);
        const rows = (await (q[c.entry] as (i: Record<string, unknown>) => Promise<Row[]>)({ keys: c.keys })) as Row[];
        expect(rows.map((r) => String(r.label))).toEqual(['A', 'C']);
      });
    }
  });

  // count() (#47 item 2) — `SELECT COUNT(*) as count FROM t[ WHERE …]` executes live + matches v1.
  it('COUNT(*) all rows: SCP `SELECT COUNT(*) as count` == v1 _count (real PG)', async () => {
    const { rows: scpRows, renderedSql } = await scpSelect(countAllDesc('postgres'), execAsync());
    expect(renderedSql).toBe(`SELECT COUNT(*) as count FROM ${T_POSTS}`);
    // v1 _count returns parseInt(rows[0].count); the same one-row [{count}] shape is asserted.
    const v1Rows = await pgQuery(pgPool!, `SELECT COUNT(*) as count FROM ${T_POSTS}`, []);
    expect(Number(scpRows[0].count)).toBe(Number(v1Rows[0].count));
    expect(Number(scpRows[0].count)).toBe(3);
  });

  it('COUNT(*) WHERE user_id: SCP == v1 _count with condition (real PG)', async () => {
    const { rows: scpRows, renderedSql } = await scpSelect(countByUserDesc('postgres', 1), execAsync());
    expect(renderedSql).toBe(`SELECT COUNT(*) as count FROM ${T_POSTS} WHERE user_id = $1`);
    expect(Number(scpRows[0].count)).toBe(2);
    // Empty result → 0 (not null): a real DB always returns one COUNT row.
    const { rows: empty } = await scpSelect(countByUserDesc('postgres', 999), execAsync());
    expect(Number(empty[0].count)).toBe(0);
  });

  // #47 item 5 — the OR-group WHERE + LIMIT/OFFSET tail (v1-sourced) execute live on PG and
  // return the SAME rows as v1 direct execution of the equivalent DBConditions OR + inline LIMIT.
  it('OR-group WHERE + LIMIT/OFFSET: SCP rows == v1 direct execution (real PG)', async () => {
    const { rows: scpRows } = await scpSelect(pageDesc('postgres', 1, 2, 0), execAsync());
    // v1 direct: an OR over the two user_ids + inline LIMIT/OFFSET (v1 inlines the count as a literal).
    const v1Params: unknown[] = [];
    const v1Where = new DBConditions({ __or__: [{ user_id: 1 }, { user_id: 2 }] }).compile(v1Params);
    let i = 0;
    const v1Sql = `SELECT id, user_id, title FROM ${T_POSTS} WHERE ${v1Where} ORDER BY id ASC LIMIT 2 OFFSET 0`.replace(/\?/g, () => `$${++i}`);
    const v1Rows = await pgQuery(pgPool!, v1Sql, v1Params);
    expect(scpRows).toEqual(v1Rows);
    expect(scpRows.length).toBe(2); // LIMIT 2 caps the page (all 3 posts belong to user 1 or 2)
  });

  it('read-relation batch (belongsTo author, INT key): the array is of the declared type — #46; SCP == v1', async () => {
    // scp_posts.user_id → scp_users.id (belongsTo). Compile the relation op, render its batch SELECT.
    const op: RelationOp = compileRelationOp({
      name: 'author',
      kind: 'belongsTo',
      targetTable: T_USERS,
      select: ['id', 'name'],
      parentKey: 'user_id',
      targetKey: 'id',
      dialect: 'postgres',
    }, (_table, column) => (column === 'id' ? 'INTEGER' : 'TEXT'));
    const parentRows = await pgQuery(pgPool!, `SELECT id, user_id FROM ${T_POSTS} ORDER BY id`, []);
    const keys = [...new Set(parentRows.map((r) => Number(r.user_id)))];
    const scpSql = renderRelationSql(op);
    expect(scpSql).toBe(`SELECT id, name FROM ${T_USERS} WHERE ${T_USERS}.id = ANY($1::bigint[])`);
    const scpChildren = await pgQuery(pgPool!, scpSql, [keys]);

    // v1 parity: the REAL v1 LazyRelation `= ANY(?::type[])` form over the same keys (`?`→`$N`).
    const v1Sql = `SELECT id, name FROM ${T_USERS} WHERE ${T_USERS}.id = ANY($1::int[])`;
    const v1Children = await pgQuery(pgPool!, v1Sql, [keys]);
    expect(scpChildren).toEqual(v1Children);
    expect(scpChildren.length).toBe(keys.length);
  });

  // #47 item 1 / #159 — COMPOSITE-key relation batch binds + executes live on PG (ONE JSON tuple param
  // expanded to typed key rows), and the (tenant_id, …) tuple correctly disambiguates the two tenants
  // sharing uid/doc_id.
  it('composite belongsTo (tenant_id, owner_id) → users2: the array of each key column binds live on PG', async () => {
    const op: RelationOp = compileRelationOp({
      name: 'owner', kind: 'belongsTo', targetTable: T_USERS2, select: ['tenant_id', 'uid', 'name'],
      parentKeys: ['tenant_id', 'owner_id'], targetKeys: ['tenant_id', 'uid'], dialect: 'postgres',
    }, compositeColumnType);
    const docs = await pgQuery(pgPool!, `SELECT tenant_id, doc_id, owner_id FROM ${T_DOCS2} ORDER BY tenant_id, doc_id`, []);
    const tuples = docs.map((d) => [Number(d.tenant_id), Number(d.owner_id)]);
    const { sql, params } = renderCompositeRelation(op, tuples);
    expect(sql).toContain('JOIN unnest($1::bigint[], $2::bigint[]) AS _unnest_');
    expect(params).toHaveLength(2); // one for each column, whatever the number of keys
    const children = await pgQuery(pgPool!, sql, params);
    // (2,100) must resolve to Bob (tenant 2), NOT Ada (tenant 1) — the composite key disambiguates.
    const bob = children.find((c) => Number(c.tenant_id) === 2 && Number(c.uid) === 100);
    expect(bob?.name).toBe('Bob');
    const ada = children.find((c) => Number(c.tenant_id) === 1 && Number(c.uid) === 100);
    expect(ada?.name).toBe('Ada');
  });

  it('composite hasMany (tenant_id, doc_id) → revs: per-tenant revisions bind live on PG', async () => {
    const op: RelationOp = compileRelationOp({
      name: 'revisions', kind: 'hasMany', targetTable: T_REVS, select: ['tenant_id', 'doc_id', 'rev'],
      parentKeys: ['tenant_id', 'doc_id'], targetKeys: ['tenant_id', 'doc_id'], order: 'rev ASC', dialect: 'postgres',
    }, compositeColumnType);
    const tuples = [[1, 10], [2, 10]]; // same doc_id 10 across two tenants
    const { sql, params } = renderCompositeRelation(op, tuples);
    const rows = await pgQuery(pgPool!, sql, params);
    const t1 = rows.filter((r) => Number(r.tenant_id) === 1).map((r) => String(r.rev)).sort();
    const t2 = rows.filter((r) => Number(r.tenant_id) === 2).map((r) => String(r.rev)).sort();
    expect(t1).toEqual(['r1', 'r2']); // tenant 1 doc 10 → r1,r2 (NOT r9)
    expect(t2).toEqual(['r9']); // tenant 2 doc 10 → r9 only
  });

  it('composite hasMany + per-parent LIMIT (tenant_id, doc_id) → revs: STATIC LATERAL caps live on PG (#47 last gap)', async () => {
    const op: RelationOp = compileRelationOp({
      name: 'latestRev', kind: 'hasMany', targetTable: T_REVS, select: ['tenant_id', 'doc_id', 'rev'],
      parentKeys: ['tenant_id', 'doc_id'], targetKeys: ['tenant_id', 'doc_id'], order: 'rev DESC', limit: 1, dialect: 'postgres',
    }, compositeColumnType);
    const tuples = [[1, 10], [1, 11], [2, 10]];
    const { sql, params } = renderCompositeRelation(op, tuples);
    // STATIC composite-LIMITED = the v1 LATERAL window over the arrays of the key columns.
    expect(sql).toContain('FROM unnest($1::bigint[], $2::bigint[]) AS _keys(key0, key1)');
    expect(params).toHaveLength(2);
    expect(sql).toContain('CROSS JOIN LATERAL');
    expect(sql).toContain('ORDER BY rev DESC LIMIT 1');
    const rows = await pgQuery(pgPool!, sql, params);
    // Each parent keeps exactly its highest rev: (1,10)→r2 [capped from r1,r2], (1,11)→r3, (2,10)→r9.
    const got = rows
      .map((r) => `${Number(r.tenant_id)}/${Number(r.doc_id)}=${String(r.rev)}`)
      .sort();
    expect(got).toEqual(['1/10=r2', '1/11=r3', '2/10=r9']);
  });

});

// ── MySQL ───────────────────────────────────────────────────────────────────────

// @verifies GEN-2, SQL-2, REL-1-1, CRUD-4
describe('WS6 integration — MySQL: SCP-compiled SQL executes + parity with v1 direct execution', () => {
  const execAsync = () => asyncCtx((sql, params) => myQuery(myConn!, sql, params));

  it('SELECT by user_id: SCP rows == v1 direct execution (`?` placeholders on real MySQL)', async () => {
    const { rows: scpRows, renderedSql } = await scpSelect(byUserDesc('mysql', 1), execAsync());
    expect(renderedSql).toBe(`SELECT id, user_id, title, view_count FROM ${T_POSTS} WHERE user_id = ? ORDER BY id ASC`);

    const v1Params: unknown[] = [];
    const v1Where = new DBConditions({ user_id: 1 }).compile(v1Params);
    const v1Sql = `SELECT id, user_id, title, view_count FROM ${T_POSTS} WHERE ${v1Where} ORDER BY id ASC`;
    const v1Rows = await myQuery(myConn!, v1Sql, v1Params);
    expect(scpRows).toEqual(v1Rows);
    expect(scpRows.length).toBeGreaterThan(0);
  });

  it('#132 row locks: ` FOR UPDATE` and ` FOR SHARE` both EXECUTE on real MySQL; rows unchanged', async () => {
    // MySQL 8.0 parses `FOR SHARE` (the 5.x spelling was `LOCK IN SHARE MODE`); the row RESULT is
    // unchanged by either lock. The tail text is the SAME one PG gets — one aggregation point, no
    // per-dialect lock branch.
    const plain = await scpSelect(byUserDesc('mysql', 1), execAsync());
    for (const [lock, tail] of [['forUpdate', 'FOR UPDATE'], ['forShare', 'FOR SHARE']] as const) {
      const { rows, renderedSql } = await scpSelect(lockedByUserDesc('mysql', 1, lock), execAsync());
      expect(renderedSql).toBe(
        `SELECT id, user_id, title, view_count FROM ${T_POSTS} WHERE user_id = ? ORDER BY id ASC ${tail}`,
      );
      expect(rows).toEqual(plain.rows);
    }
    expect(plain.rows.length).toBeGreaterThan(0);
  });

  it('SELECT IN-list: a parameter for each value (no cast token — MySQL); SCP rows == v1', async () => {
    const { rows: scpRows, renderedSql } = await scpSelect(byIdsDesc('mysql', [1, 3]), execAsync());
    expect(renderedSql).toContain('IN (?, ?)');
    expect(scpRows.map((r) => Number(r.id))).toEqual([1, 3]);
  });

  // #46 item 4 — every element type binds live in a list of MySQL (`listFormatter`, `json-array.ts`). Each selects the stable
  // `label` → [A,C].
  const myTypeCases: { entry: string; col: string; keys: unknown[] }[] = [
    { entry: 'ByBig', col: 'big', keys: [TYPED_BIG_TS[0], TYPED_BIG_TS[2]] },
    { entry: 'ByTxt', col: 'txt', keys: ['alpha', 'gamma'] },
    { entry: 'ByFlag', col: 'flag', keys: [true] },
    { entry: 'ByTs', col: 'ts', keys: [TYPED_TS_TS[0], TYPED_TS_TS[2]] },
    { entry: 'ByAmt', col: 'amt', keys: [10.5, 30.75] },
  ];
  for (const c of myTypeCases) {
    it(`SELECT IN-list ${c.entry} binds live on MySQL — #46 item 4`, async () => {
      const { rows: scpRows } = await scpSelect(byTypedDesc('mysql', c.col, c.keys), execAsync());
      expect(scpRows.map((r) => String(r.label))).toEqual(['A', 'C']);
    });
  }

  // count() (#47 item 2) — `SELECT COUNT(*) as count FROM t[ WHERE …]` executes live on MySQL.
  it('COUNT(*) all rows + WHERE: SCP `SELECT COUNT(*) as count` on real MySQL', async () => {
    const all = await scpSelect(countAllDesc('mysql'), execAsync());
    expect(all.renderedSql).toBe(`SELECT COUNT(*) as count FROM ${T_POSTS}`);
    expect(Number(all.rows[0].count)).toBe(3);
    const byUser = await scpSelect(countByUserDesc('mysql', 1), execAsync());
    expect(Number(byUser.rows[0].count)).toBe(2);
  });

  // #47 item 5 — OR-group WHERE + LIMIT/OFFSET tail (v1-sourced) execute live on MySQL, rows == v1.
  it('OR-group WHERE + LIMIT/OFFSET: SCP rows == v1 direct execution (real MySQL)', async () => {
    const { rows: scpRows } = await scpSelect(pageDesc('mysql', 1, 2, 0), execAsync());
    const v1Params: unknown[] = [];
    const v1Where = new DBConditions({ __or__: [{ user_id: 1 }, { user_id: 2 }] }).compile(v1Params);
    const v1Sql = `SELECT id, user_id, title FROM ${T_POSTS} WHERE ${v1Where} ORDER BY id ASC LIMIT 2 OFFSET 0`;
    const v1Rows = await myQuery(myConn!, v1Sql, v1Params);
    expect(scpRows).toEqual(v1Rows);
    expect(scpRows.length).toBe(2);
  });

  it('read-relation batch (belongsTo author): a parameter for each key == v1 on real MySQL', async () => {
    const op: RelationOp = compileRelationOp({
      name: 'author',
      kind: 'belongsTo',
      targetTable: T_USERS,
      select: ['id', 'name'],
      parentKey: 'user_id',
      targetKey: 'id',
      dialect: 'mysql',
    });
    const parentRows = await myQuery(myConn!, `SELECT id, user_id FROM ${T_POSTS} ORDER BY id`, []);
    const keys = [...new Set(parentRows.map((r) => Number(r.user_id)))];
    const { sql: scpSql, params: scpParams } = laidOut(LIST_MARK + op.sql, [keys]);
    const scpChildren = await myQuery(myConn!, scpSql, scpParams);

    const v1Params: unknown[] = [];
    const v1Where = new DBConditions({ id: keys }).compile(v1Params);
    const v1Sql = `SELECT id, name FROM ${T_USERS} WHERE ${v1Where}`;
    const v1Children = await myQuery(myConn!, v1Sql, v1Params);
    // Same rows (order-independent).
    expect([...scpChildren].sort((a, b) => Number(a.id) - Number(b.id))).toEqual(v1Children);
    expect(scpChildren.length).toBe(keys.length);
  });

  // #47 item 1 — COMPOSITE-key relation batch binds + executes live on MySQL (a parameter for
  // each value, `(k1,k2) IN ((?, ?), …)`), disambiguating tenants sharing uid/doc_id.
  it('composite belongsTo (tenant_id, owner_id): the tuples bind live on MySQL', async () => {
    const op: RelationOp = compileRelationOp({
      name: 'owner', kind: 'belongsTo', targetTable: T_USERS2, select: ['tenant_id', 'uid', 'name'],
      parentKeys: ['tenant_id', 'owner_id'], targetKeys: ['tenant_id', 'uid'], dialect: 'mysql',
    }, compositeColumnType);
    const tuples = [[1, 100], [2, 100]]; // same uid 100 across two tenants
    const { sql, params } = renderCompositeRelation(op, tuples);
    const children = await myQuery(myConn!, sql, params);
    const bob = children.find((c) => Number(c.tenant_id) === 2 && Number(c.uid) === 100);
    const ada = children.find((c) => Number(c.tenant_id) === 1 && Number(c.uid) === 100);
    expect(bob?.name).toBe('Bob');
    expect(ada?.name).toBe('Ada');
    expect(children.length).toBe(2); // exactly the two composite matches, no cross-tenant bleed
  });

  it('composite hasMany (tenant_id, doc_id) → revs: per-tenant revisions bind live on MySQL', async () => {
    const op: RelationOp = compileRelationOp({
      name: 'revisions', kind: 'hasMany', targetTable: T_REVS, select: ['tenant_id', 'doc_id', 'rev'],
      parentKeys: ['tenant_id', 'doc_id'], targetKeys: ['tenant_id', 'doc_id'], order: 'rev ASC', dialect: 'mysql',
    }, compositeColumnType);
    const { sql, params } = renderCompositeRelation(op, [[1, 10], [2, 10]]);
    const rows = await myQuery(myConn!, sql, params);
    const t1 = rows.filter((r) => Number(r.tenant_id) === 1).map((r) => String(r.rev)).sort();
    const t2 = rows.filter((r) => Number(r.tenant_id) === 2).map((r) => String(r.rev)).sort();
    expect(t1).toEqual(['r1', 'r2']);
    expect(t2).toEqual(['r9']);
  });

  it('composite hasMany + per-parent LIMIT (tenant_id, doc_id) → revs: STATIC ROW_NUMBER caps live on MySQL (#47 last gap)', async () => {
    const op: RelationOp = compileRelationOp({
      name: 'latestRev', kind: 'hasMany', targetTable: T_REVS, select: ['tenant_id', 'doc_id', 'rev'],
      parentKeys: ['tenant_id', 'doc_id'], targetKeys: ['tenant_id', 'doc_id'], order: 'rev DESC', limit: 1, dialect: 'mysql',
    }, compositeColumnType);
    const { sql, params } = renderCompositeRelation(op, [[1, 10], [1, 11], [2, 10]]);
    // STATIC composite-LIMITED = v1 ROW_NUMBER window + the tuples of the keys.
    expect(sql).toContain('ROW_NUMBER() OVER (PARTITION BY tenant_id, doc_id ORDER BY rev DESC)');
    expect(sql).toContain('IN ((?, ?), (?, ?), (?, ?))');
    const rows = await myQuery(myConn!, sql, params);
    const got = rows
      .map((r) => `${Number(r.tenant_id)}/${Number(r.doc_id)}=${String(r.rev)}`)
      .sort();
    // Each parent keeps exactly its highest rev: (1,10)→r2 [capped], (1,11)→r3, (2,10)→r9.
    expect(got).toEqual(['1/10=r2', '1/11=r3', '2/10=r9']);
  });

});

// ── Writes keyed by a set of keys, as an application writes them: DBModel on the real DBs ──
const CONFIGS = { postgres: { ...pgConfig, driver: 'postgres' as const }, mysql: mysqlConfig, sqlite: sqliteConfig };

// #377 — a COMPOSITE-key delete deletes exactly the given key TUPLES. Split into per-column IN-lists
// (`tenant_id IN (…) AND id IN (…)`) it would delete their cross product. Asserted on the SURVIVING rows
// (not SQL bytes), on all three dialects, with keys that differ in BOTH columns — the case a single-tenant
// key set hides. A tuple that does not hold a value of each column is refused: `RelationKeys.test.ts`,
// 'delete() fails on a tuple that does not hold a value of each column'.
// @verifies SQL-2, CRUD-3
describe('#377 composite-PK delete deletes exactly the given tuples (PG + MySQL + SQLite)', () => {
  const T = 'scp377_tenant_rows';
  const SEED: [number, number][] = [[1, 1], [1, 2], [2, 1], [2, 2], [3, 1], [3, 2]];
  const SURVIVORS = ['1:2', '2:1', '3:1', '3:2'];
  const ORDERED = `SELECT tenant_id, id FROM ${T} ORDER BY tenant_id, id`;

  for (const dialect of ['postgres', 'mysql', 'sqlite'] as const) {
    it(`[${dialect}] only the two tuples go`, async () => {
      const Base = DBModel.createDBBase(CONFIGS[dialect]);
      @model(T)
      class RowModel extends Base {
        @column.bigint({ primaryKey: true }) tenant_id?: bigint;
        @column.bigint({ primaryKey: true }) id?: bigint;
      }
      const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;
      await Base.execute(`DROP TABLE IF EXISTS ${T}`);
      await Base.execute(`CREATE TABLE ${T} (tenant_id INT NOT NULL, id INT NOT NULL, PRIMARY KEY (tenant_id, id))`);
      for (const [t, i] of SEED) await Base.execute(`INSERT INTO ${T} VALUES (${t}, ${i})`);
      await Base.transaction(() => Row.delete([[[Row.tenant_id, Row.id], [[1n, 1n], [2n, 2n]]]]));
      const left = (await Base.execute(ORDERED)).rows.map((r) => `${Number(r.tenant_id)}:${Number(r.id)}`);
      expect(left).toEqual(SURVIVORS);
      await Base.execute(`DROP TABLE IF EXISTS ${T}`);
    });
  }

  it('[mysql] the composite key compares a BIGINT key exactly (the #376 typing), given as a bigint and as a string', async () => {
    const B = 'scp377_big_rows';
    const BOUND = '1234567890123456789';
    const ALL = ['1234567890123456700', '1234567890123456701', BOUND, '1234567890123456800'];
    const Base = DBModel.createDBBase(CONFIGS.mysql);
    @model(B)
    class RowModel extends Base {
      @column.bigint({ primaryKey: true }) tenant_id?: bigint;
      @column.bigint({ primaryKey: true }) id?: bigint;
    }
    const Row = RowModel as typeof RowModel & ColumnsOf<RowModel>;
    for (const id of [BigInt(BOUND), BOUND as never as bigint]) {
      await Base.execute(`DROP TABLE IF EXISTS ${B}`);
      await Base.execute(`CREATE TABLE ${B} (tenant_id INT NOT NULL, id BIGINT NOT NULL, PRIMARY KEY (tenant_id, id))`);
      for (const seeded of ALL) await Base.execute(`INSERT INTO ${B} VALUES (7, ${seeded})`);
      await Base.transaction(() => Row.delete([[[Row.tenant_id, Row.id], [[7n, id]]]]));
      const left = (await Base.execute(`SELECT CAST(id AS CHAR) AS id FROM ${B} ORDER BY id`)).rows;
      expect(left.map((r) => r.id), typeof id).toEqual(ALL.filter((v) => v !== BOUND));
    }
    await Base.execute(`DROP TABLE IF EXISTS ${B}`);
  });
});

// #381 — a GENERATED updateMany matches its key exactly. The codegen batch Update
// (`compileWriteNode`, the compile the lowering runs with the model's column-type resolver)
// handed MySQL `records: []`, so every JSON_TABLE column — the KEY included — was read as `JSON_UNQUOTE`
// text and `ON u.k = JSON_UNQUOTE(v.k)` compared a string with a BIGINT as DOUBLE: one supplied key on a
// non-indexed BIGINT column overwrote the other tenants' rows that round to the same double. The
// statement below is the one baked into every runtime's generated module; it binds the records array
// to each `?`, as the generated `Db.query(sql, [rows, …])` does.
// @verifies CRUD-6-01, SQL-2
describe('#381 codegen MySQL updateMany keyed by a non-indexed BIGINT updates exactly one row', () => {
  const T = 'scp381_ext_rows';
  const TYPES: Record<string, string> = { id: 'INT', tenant: 'INT', ext_id: 'BIGINT', v: 'VARCHAR(20)' };
  const resolveType = (_table: string, column: string): string => {
    const t = TYPES[column];
    if (t === undefined) throw new Error(`no declared type for ${column}`);
    return t;
  };

  it('[mysql] one key, one row', async () => {
    await myConn!.query(`DROP TABLE IF EXISTS ${T}`);
    await myConn!.query(`CREATE TABLE ${T} (id INT PRIMARY KEY, tenant INT NOT NULL, ext_id BIGINT NOT NULL, v VARCHAR(20) NOT NULL)`);
    await myConn!.query(
      `INSERT INTO ${T} VALUES (1, 1, 1900000000000000001, 'a'), (2, 2, 1900000000000000000, 'b'), (3, 2, 1900000000000000002, 'b')`,
    );
    const op = compileWriteNode(
      { component: 'Update', ports: { table: T, batch: 'true', 'key.ext_id': 'rows', 'set.v': 'rows' } } as Parameters<typeof compileWriteNode>[0],
      'mysql',
      resolveType,
    );
    const rows = encodeJsonArrayParam('mysql', [{ ext_id: 1900000000000000001n, v: 'mine' }]);
    const [res] = await myConn!.query(op.sql, op.params.map(() => rows));
    expect((res as { affectedRows: number }).affectedRows).toBe(1);
    const after = await myQuery(myConn!, `SELECT id, v FROM ${T} ORDER BY id`, []);
    expect(after.map((r) => `${Number(r.id)}:${String(r.v)}`)).toEqual(['1:mine', '2:b', '3:b']);
  });

  afterAll(async () => {
    await myConn?.query(`DROP TABLE IF EXISTS ${T}`).catch(() => undefined);
  });
});

// Refs #378 / #381 — the writes of many rows match a key by ONE rule (json-array's). A non-indexed
// DECIMAL(30,0) key given as a STRING: read as `JSON_UNQUOTE` text it compared with the column as DOUBLE, so
// its double neighbours (1e11 apart at this magnitude) were written too. The key is typed from the model's
// declared column and hits exactly its row. (A column with no declared type cannot be declared at all.)
// @verifies CRUD-6-01, SQL-2
describe('writes of many rows match a DECIMAL string key exactly (Refs #378 #381)', () => {
  const T_DEC = 'scp_dec_keys';
  const K = '1234567890123456789012345678';
  const ROWS: [number, string][] = [[1, '1234567890123456789012345677'], [2, K], [3, '1234567890123456789012345679']];
  const Base = DBModel.createDBBase(CONFIGS.mysql);
  @model(T_DEC)
  class TypedModel extends Base {
    @column.bigint({ primaryKey: true }) id?: bigint;
    @column.decimal() k?: string;
    @column.text() v?: string;
  }
  const Typed = TypedModel as typeof TypedModel & ColumnsOf<TypedModel>;
  async function seed(): Promise<void> {
    await Base.execute(`DROP TABLE IF EXISTS ${T_DEC}`);
    await Base.execute(`CREATE TABLE ${T_DEC} (id INT PRIMARY KEY, k DECIMAL(30,0) NOT NULL, v VARCHAR(20) NOT NULL)`);
    for (const [id, k] of ROWS) await Base.execute(`INSERT INTO ${T_DEC} VALUES (${id}, ${k}, 'seed')`);
  }
  const state = async (): Promise<string[]> =>
    (await Base.execute(`SELECT id, v FROM ${T_DEC} ORDER BY id`)).rows.map((r) => `${Number(r.id)}:${String(r.v)}`);

  it('[mysql] updateMany through the decorated model updates exactly the bound row', async () => {
    await seed();
    await Base.transaction(() => Typed.updateMany([[[Typed.k, K], [Typed.v, 'hit']]], { keyColumns: Typed.k }));
    expect(await state()).toEqual(['1:seed', '2:hit', '3:seed']);
  });

  it('[mysql] delete by a list of keys through the decorated model deletes exactly the bound row', async () => {
    await seed();
    await Base.transaction(() => Typed.delete([[Typed.k, [K]]]));
    expect(await state()).toEqual(['1:seed', '3:seed']);
  });

  afterAll(async () => {
    await Base.execute(`DROP TABLE IF EXISTS ${T_DEC}`).catch(() => undefined);
  });
});
