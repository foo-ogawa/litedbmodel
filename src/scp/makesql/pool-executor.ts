/**
 * litedbmodel v2 SCP — pooled async `SqlExecutor` factories for PG / MySQL (#40).
 *
 * The read-graph async execution model (`executeReadGraphAsync`) dispatches independent sibling
 * relations in bounded parallel via bc `runBehaviorAsync`. For that concurrency to become REAL
 * parallel DB I/O the driver seam must be an async CONNECTION POOL — each concurrent `exec` call
 * checks out a DISTINCT pooled connection. These factories adapt a `pg.Pool` / `mysql2` pool to the
 * {@link SqlExecutor} seam.
 *
 * The read graph already renders the dialect placeholder form (`$N` for postgres, `?` for
 * MySQL/SQLite, via `renderPlaceholders`) and flattens params 1:1, so each executor is a THIN
 * adapter — it passes the already-rendered `{ sql, params }` straight to the pool. The pool sizing
 * should be aligned with the plan's `concurrency` (default 16) so `concurrency` sibling relations
 * can each hold a live connection without queueing.
 *
 * `pg` / `mysql2` are optional peer dependencies loaded dynamically — importing this module does not
 * force either into a consumer that only uses the sync better-sqlite3 conformance path.
 */

import type { AsyncConnection, AsyncConnectionPool, RowDecoding, Rows, RunInfo } from '../exec-context';
import type { ResolvedConnectionConfig, PoolFactory, PoolCloser } from '../connection-routing';
// MySQL parses no RETURNING — the write→re-select derivation lives in ONE place for all five runtimes.
import { buildMysqlReselect, bindReselect, writtenRowCount, checkRecovered, keyedSelectSql, MYSQL_ER_DUP_ENTRY, type MysqlReselect } from './mysql-returning';
import { guardLeasedClient, guardIdlePoolErrors, type LeasedClientLike } from '../../connection-errors';
import { defaultLogger } from '../../drivers/types';
import { PgStatements } from '../../drivers/pg-statements';

// ── TS read-path driver de-box config (issue #59) ─────────────────────────────
// The read-path materializer (`materializeCell`) coerces each driver cell to the JS form its SQL
// column type declares (BIGINT→bigint, DATE→string, …). For that to be LOSSLESS the driver must
// hand the value over in a coercible form:
//   - PG: int8 (OID 20) already arrives as a STRING; DATE/TIMESTAMP/TIMESTAMPTZ arrive as a JS
//     Date by default (TZ-shifted). `configurePgDeboxTypeParsers` registers `pg` type parsers so
//     the date family arrives as its NATIVE TEXTUAL form (carrying TZ for timestamptz) — the
//     value-preserving string the materializer expects. This is a GLOBAL `pg` setting (pg has no
//     per-pool parser), applied once by the consumer that owns the pg import.
//   - MySQL: BIGINT arrives as a rounded JS number by default (LOSSY). The pool MUST be built with
//     `mysqlDeboxPoolOptions` (`supportBigNumbers + bigNumberStrings` so BIGINT→string, and
//     `dateStrings` so the date family→string). `mysqlDeboxPoolOptions` is those options.

/** PG type OIDs for the integer family + the date/time family. */
const PG_OID = { INT2: 21, INT4: 23, INT8: 20, DATE: 1082, TIMESTAMP: 1114, TIMESTAMPTZ: 1184, TIME: 1083, TIMETZ: 1266 } as const;

/** The minimal `pg.types` surface: register a per-OID text parser. */
export interface PgTypesLike {
  setTypeParser(oid: number, parser: (value: string) => unknown): void;
}

/**
 * Register `pg` type parsers so the read-path de-box (issue #59) gets coercible values: the
 * DATE/TIMESTAMP/TIMESTAMPTZ/TIME family is returned as its NATIVE TEXTUAL string (NOT a JS Date),
 * honoring the `date→string` outType and carrying the TZ for timestamptz; and the int2/int4/int8 family
 * as a BigInt, the TS plane's `int` value model. Idempotent. Call ONCE, before building the pool, from
 * the consumer that owns the `pg` module (`import { types } from 'pg'; configurePgDeboxTypeParsers(types)`).
 *
 * WHY the GLOBAL parser (a documented, deliberate exception): `pg`'s default DATE parser builds a JS
 * `Date` at LOCAL midnight, which shifts the UTC CALENDAR DAY (e.g. `2026-07-14` → a Date whose UTC
 * day is `2026-07-13`). That loss happens INSIDE the driver, BEFORE the materializer sees the value —
 * so materializer-side coercion CANNOT recover the correct calendar day from the already-shifted
 * Date. Reading the native text (this parser) is the only lossless option, and `pg` exposes type
 * parsers only at module (process-global) scope. It is set ONCE at pool creation, not per read. The
 * materializer's `Date → ISO string` path remains as a defensive fallback for any driver/config that
 * still slips a Date through, but the correct-day guarantee for pg DATE comes from this parser.
 */
export function configurePgDeboxTypeParsers(types: PgTypesLike): void {
  const asString = (v: string): string => v; // identity: keep the driver's native textual form
  // An INTEGER column must arrive in bc's `int` value model, which on the TS plane is a BigInt. `pg`'s
  // defaults hand back a JS number for int2/int4 and a string for int8, and bc classifies a JS number as
  // FLOAT — so a column declared `Int` failed its outType check with `expected int, got float` on every
  // read. The OID says the column is an integer, so nothing is guessed from the value: a REAL column
  // whose value happens to be integral still arrives as a float. sqlite gets the same guarantee from
  // better-sqlite3's `safeIntegers`, MySQL from {@link mysqlDeboxPoolOptions}'s integer typeCast.
  const asBigInt = (v: string): bigint => BigInt(v);
  types.setTypeParser(PG_OID.INT2, asBigInt);
  types.setTypeParser(PG_OID.INT4, asBigInt);
  types.setTypeParser(PG_OID.INT8, asBigInt);
  types.setTypeParser(PG_OID.DATE, asString);
  types.setTypeParser(PG_OID.TIMESTAMP, asString);
  types.setTypeParser(PG_OID.TIMESTAMPTZ, asString);
  types.setTypeParser(PG_OID.TIME, asString);
  types.setTypeParser(PG_OID.TIMETZ, asString);
}

/**
 * The `mysql2` pool options the read-path de-box (issue #59) requires: `supportBigNumbers` +
 * `bigNumberStrings` so BIGINT arrives as an EXACT string (→ bigint; a plain number would already
 * have rounded it), and `dateStrings` so the DATE/TIMESTAMP/DATETIME family arrives as its native
 * textual string (→ the `date→string` outType, NOT a JS Date). Spread into `mysql.createPool(...)`.
 */
export const mysqlDeboxPoolOptions = {
  supportBigNumbers: true,
  bigNumberStrings: true,
  dateStrings: true,
  /**
   * An INTEGER column must arrive in bc's `int` value model — a BigInt on the TS plane. `mysql2` hands
   * back a JS number for TINY/SHORT/INT24/LONG (only BIGINT becomes a string, via `bigNumberStrings`),
   * and bc classifies a JS number as FLOAT, so a column declared `Int` failed its outType check with
   * `expected int, got float`. The FIELD TYPE decides, never the value: a DOUBLE/DECIMAL column whose
   * value happens to be integral still arrives as a float. sqlite gets the same guarantee from
   * better-sqlite3's `safeIntegers`, PostgreSQL from {@link configurePgDeboxTypeParsers}'s int OIDs.
   */
  typeCast(field: MysqlFieldLike, next: () => unknown): unknown {
    if (MYSQL_INT_TYPES.has(field.type)) {
      const raw = field.string();
      return raw === null ? null : BigInt(raw);
    }
    return next();
  },
} as const;

/** The `mysql2` field surface `typeCast` reads: the column's declared type and its raw text. */
export interface MysqlFieldLike {
  readonly type: string;
  string(encoding?: string): string | null;
}

/**
 * `mysql2`'s field-type names for the INTEGER family. NEWDECIMAL / DOUBLE / FLOAT are deliberately
 * absent — they are float columns, whatever their values look like.
 */
const MYSQL_INT_TYPES: ReadonlySet<string> = new Set(['TINY', 'SHORT', 'INT24', 'LONG', 'LONGLONG']);

/** The typeCast of a `'server-text'` read: a JSON keeps the text the server wrote. */
function serverTextCast(field: MysqlFieldLike, next: () => unknown): unknown {
  return field.type === 'JSON' ? field.string('utf8') : mysqlDeboxPoolOptions.typeCast(field, next);
}

/** The minimal `pg.Pool` surface we need: `query(text, values)` resolving `{ rows }`. */
export interface PgPoolLike {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/** The minimal `mysql2/promise` pool surface: `query(sql, values)` resolving `[rows, fields]`. */
export interface MysqlPoolLike {
  query(sql: string, values?: unknown[]): Promise<[Record<string, unknown>[], unknown]>;
}


/**
 * Adapt a `mysql2/promise` pool to the async executor seam. `pool.query` acquires + releases a
 * pooled connection per call, so concurrent siblings run in parallel. The graph renders `?`
 * placeholders for the `mysql` dialect — `mysql2`'s native form.
 *
 * Recommend `connectionLimit` ≥ the plan's `concurrency` (default 16).
 */
// ── Production de-box executor factories (issue #59) ──────────────────────────
// The read-path materializer needs the driver to hand over BIGINT as a string and (ideally) DATE
// as a string. These factories build a correctly-configured pool AND return its executor in ONE
// call, so the async production path (`executeBehaviorAsync`) is de-box-correct by construction —
// not reliant on a caller hand-spreading options. `pg` / `mysql2` are passed in (optional peer
// deps — this module imports neither), keeping the runtime driver-agnostic.

/** Minimal `pg` module surface: a `Pool` ctor + the global `types.setTypeParser`. */
export interface PgModuleLike {
  Pool: new (config: Record<string, unknown>) => PgPoolLike & { end?: () => Promise<void> };
  types: PgTypesLike;
}

/** Minimal `mysql2/promise` module surface: `createPool`. */
export interface Mysql2ModuleLike {
  createPool(config: Record<string, unknown>): MysqlPoolLike & { end?: () => Promise<void> };
}




// ── Phase A (#75): OWNED-connection pool adapters — the per-execution-ownership substrate ─────
//
// `pgPoolExecutor` / `mysqlPoolExecutor` above are the READ fan-out seam (acquire-run-release per
// statement). A TRANSACTION instead needs ONE owned connection held across BEGIN…COMMIT — the
// `AsyncConnectionPool` contract (`../exec-context`). These adapters expose a pg / mysql2 pool as
// that owned-connection pool so `withTransactionAsync` pins one connection per tx and concurrent
// transactions never share a connection (the isolation the shared-`pool.query`-per-statement model
// violates). Query results de-box exactly as the read executors above (same pool config).

/** A pg `Pool` that hands out an owned `PoolClient` (`connect()` → `release()`). */
export interface PgOwnedPoolLike {
  connect(): Promise<PgPoolClientLike>;
}
/** The per-query `types` of pg: the parser of each column of the result. */
export interface PgQueryTypes {
  getTypeParser(oid: number, format: 'text' | 'binary'): (value: string) => unknown;
}
/** The pg `PoolClient`: parameterized `query`, and `release(destroy?)` back to the pool. */
export interface PgPoolClientLike extends LeasedClientLike {
  query(text: string | { text: string; name?: string; types?: PgQueryTypes }, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null; command?: string }>;
  release(destroy?: Error | boolean): void;
  /** The parser of a column type. A client without it decodes every row its own way. */
  getTypeParser?(oid: number, format: 'text' | 'binary'): (value: string) => unknown;
}

/**
 * The names of the `$N`-form texts that repeat on a pool of the caller's. The caller's pool can outlive or be
 * shared between copies of this module, so the names carry a token of this copy and are never reused.
 */
const statements = new PgStatements(`ldbs_${Math.random().toString(36).slice(2, 10)}_`, (sql) => sql);

/** The PostgreSQL types {@link RowDecoding} `'server-text'` leaves as the server wrote them: json, jsonb, interval. */
const PG_TEXT_TYPES: ReadonlySet<number> = new Set([114, 3802, 1186]);
/** … and the array types whose elements it leaves so: numeric, timestamp, date, timestamptz, json, jsonb, interval. */
const PG_TEXT_ARRAYS: ReadonlySet<number> = new Set([1231, 1115, 1182, 1185, 199, 3807, 1187]);
const PG_INT8_ARRAY = 1016;
const PG_TEXT_ARRAY = 1009;

type PgTypeParser = (value: string) => unknown;
const asServerText: PgTypeParser = (value) => value;

/** One leased pg client as an {@link AsyncConnection}. */
class PgConnection implements AsyncConnection {
  // pg-pool detaches its idle 'error' listener while the client is leased: receive it here.
  private readonly settle: ReturnType<typeof guardLeasedClient>;

  constructor(private readonly client: PgPoolClientLike, private readonly prepare: boolean) {
    this.settle = guardLeasedClient(client, defaultLogger);
  }

  async execute(sql: string, params: readonly unknown[], decoding?: RowDecoding): Promise<Rows> {
    return (await this.query(sql, params, decoding)).rows;
  }

  async run(sql: string, params: readonly unknown[]): Promise<RunInfo> {
    const { rowCount, command } = await this.query(sql, params);
    const changes = rowCount ?? 0;
    return command === 'ROLLBACK' ? { changes, lastInsertRowid: 0, command } : { changes, lastInsertRowid: 0 };
  }

  release(destroy: boolean): void {
    this.client.release(this.settle(destroy));
  }

  /** The parsers of a `'server-text'` read: pg asks the `types` of a query for the parser of each column. */
  getTypeParser(oid: number, format: 'text' | 'binary'): PgTypeParser {
    const { client } = this;
    if (format !== 'text') return client.getTypeParser!(oid, format);
    if (PG_TEXT_TYPES.has(oid)) return asServerText;
    if (PG_TEXT_ARRAYS.has(oid)) return client.getTypeParser!(PG_TEXT_ARRAY, format);
    const parse = client.getTypeParser!(oid, format);
    if (oid !== PG_INT8_ARRAY) return parse;
    return (value) => (parse(value) as unknown[]).map((e) => (typeof e === 'string' ? BigInt(e) : e));
  }

  /** Run one statement: a text that repeats runs as a prepared statement, parsed once per connection. */
  private query(sql: string, params: readonly unknown[], decoding?: RowDecoding): ReturnType<PgPoolClientLike['query']> {
    const s = this.prepare ? statements.resolve(sql) : undefined;
    const name = s?.name === undefined || s.isMulti ? undefined : s.name;
    const types = decoding !== undefined && this.client.getTypeParser !== undefined ? this : undefined;
    const text = name === undefined && types === undefined
      ? sql
      : { text: sql, ...(name === undefined ? {} : { name }), ...(types === undefined ? {} : { types }) };
    return this.client.query(text, params as unknown[]);
  }
}

/**
 * Adapt a pg `Pool` to the {@link AsyncConnectionPool} contract — `acquire` checks out an owned
 * `PoolClient`, `release` returns it (destroyed on a poisoned tx). Feed this to
 * `withTransactionAsync` for per-execution connection ownership.
 *
 * `preparedStatements: true` runs a text that repeats as a prepared statement: from its second time, `query`
 * receives a `name` with the text. It is off by default, since the pool is the caller's.
 */
export function pgConnectionPool(pool: PgOwnedPoolLike, options: { readonly preparedStatements?: boolean } = {}): AsyncConnectionPool {
  const prepare = options.preparedStatements === true;
  return {
    async acquire() {
      return new PgConnection(await pool.connect(), prepare);
    },
    async release(conn, destroy) {
      if (conn instanceof PgConnection) conn.release(destroy === true);
    },
  };
}

/** A mysql2/promise `Pool` that hands out an owned connection (`getConnection()` → `release()`). */
export interface MysqlOwnedPoolLike {
  getConnection(): Promise<MysqlPoolConnLike>;
}
/** A mysql2 `typeCast`: the value of one field. */
export type MysqlTypeCast = (field: MysqlFieldLike, next: () => unknown) => unknown;
/** A mysql2/promise pooled connection: `query`, and `release()` back to the pool. */
export interface MysqlPoolConnLike {
  query(sql: string | { sql: string; typeCast: MysqlTypeCast }, values?: unknown[]): Promise<[unknown, unknown]>;
  release(): void;
  destroy(): void;
}

/**
 * What the MySQL RETURNING emulation runs on: a mysql2/promise connection's `query`, and `destroy()` for a
 * connection whose transaction it could not end.
 */
export interface MysqlQueryLike {
  query(sql: string | { sql: string; typeCast: MysqlTypeCast }, values?: unknown[]): Promise<[unknown, unknown]>;
  destroy(): void;
}

/** The OK packet's "a transaction is open" status bit (`mysql2/lib/constants/server_status.js`). */
const SERVER_STATUS_IN_TRANS = 1;

/**
 * Run a write that declares a `RETURNING` ({@link buildMysqlReselect} derived `reselect` from it) on ONE
 * mysql2 connection and return the rows it wrote: MySQL parses no `RETURNING`, so the write runs stripped
 * and its rows are recovered by a SELECT on THIS connection (locked before the write for an UPDATE / a
 * DELETE, after it otherwise).
 *
 * This is the ONE executor of the emulation in TypeScript: the SCP connection adapter
 * ({@link mysqlConnectionPool}) and the v1 MySQL driver (`src/drivers/mysql.ts`) both run their RETURNING
 * writes through it, so they cannot return different rows.
 *
 * The steps run ATOMICALLY: inside the connection's open transaction, or in their own BEGIN … COMMIT
 * (ROLLBACK when a step fails, and the step's own failure is thrown). A connection whose COMMIT or ROLLBACK
 * failed is destroyed: its transaction may still be open, and the pool must not hand it to the next caller.
 * Whether a transaction is open is the SERVER's answer —
 * the `SERVER_STATUS_IN_TRANS` flag of an OK packet — since a BEGIN need not have passed through here.
 */
export async function mysqlReturning(conn: MysqlQueryLike, reselect: MysqlReselect, params: readonly unknown[]): Promise<Rows> {
  const rowsOf = (raw: unknown): Rows => (Array.isArray(raw) ? raw : []) as Rows;
  const bound = params as unknown[];
  const steps = async (): Promise<Rows> => {
    if (reselect.before) {
      // DELETE…RETURNING: the locked pre-image IS the written row set — capture it, THEN delete, and
      // the DELETE must have removed exactly those rows.
      const [pre] = await conn.query(reselect.selectSql, bindReselect(reselect.binds, bound, 0, 0));
      const [res] = await conn.query(reselect.writeSql, bound);
      const affected = Number((res as { affectedRows?: number })?.affectedRows ?? 0);
      return checkRecovered(rowsOf(pre), writtenRowCount(reselect.written, affected), reselect.writeSql) as Rows;
    }
    if (reselect.lockSql !== '') {
      // UPDATE…RETURNING: recover the written rows by the keys locked BEFORE the write (never by the
      // WHERE re-evaluated after it).
      const locked = rowsOf((await conn.query(reselect.lockSql, bindReselect(reselect.lockBinds, bound, 0, 0)))[0]);
      await conn.query(reselect.writeSql, bound);
      if (locked.length === 0) return [];
      const keyValues = locked.flatMap((k) => reselect.keyCols.map((c) => (k as Record<string, unknown>)[c]));
      const [rows] = await conn.query(keyedSelectSql(reselect, locked.length), keyValues);
      return checkRecovered(rowsOf(rows), locked.length, reselect.writeSql) as Rows;
    }
    if (reselect.anchorSql !== '') await conn.query(reselect.anchorSql);
    let res: unknown;
    try {
      [res] = await conn.query(reselect.writeSql, bound);
    } catch (e) {
      // An insert-or-ignore's duplicate key: the conflict it skips — it wrote nothing (only the statement rolled back).
      if (reselect.duplicateIsSkip && (e as { errno?: number }).errno === MYSQL_ER_DUP_ENTRY) return [];
      throw e;
    }
    const h = res as { affectedRows?: number; insertId?: number };
    const lastId = Number(h?.insertId ?? 0);
    const affected = Number(h?.affectedRows ?? 0);
    // A write that wrote no row (an INSERT IGNORE that hit a conflict) returns nothing.
    const written = writtenRowCount(reselect.written, affected);
    if (written === 0) return [];
    const [rows] = await conn.query(reselect.selectSql, bindReselect(reselect.binds, bound, lastId, affected));
    return checkRecovered(rowsOf(rows), written, reselect.writeSql) as Rows;
  };
  const [probe] = await conn.query('DO 0');
  if (((probe as { serverStatus?: number }).serverStatus ?? 0) & SERVER_STATUS_IN_TRANS) return steps();
  await conn.query('BEGIN');
  let r: Rows;
  try {
    r = await steps();
  } catch (e) {
    try {
      await conn.query('ROLLBACK');
    } catch {
      conn.destroy();
    }
    throw e;
  }
  try {
    await conn.query('COMMIT');
  } catch (e) {
    conn.destroy();
    throw e;
  }
  return r;
}

/** The end of the last statement in line on a connection that runs the RETURNING emulation. */
const lines = new WeakMap<MysqlQueryLike, Promise<unknown>>();

/**
 * Send a statement on `conn`. The emulation's steps are ONE statement to the caller: while they run, the
 * other statements of the same connection wait in line behind them.
 */
function inTurn<T>(conn: MysqlQueryLike, emulated: boolean, send: () => Promise<T>): Promise<T> {
  const before = lines.get(conn);
  if (before === undefined && !emulated) return send();
  const sent = before === undefined ? send() : before.then(send);
  const end: Promise<void> = sent.then(() => undefined, () => undefined).then(() => {
    if (lines.get(conn) === end) lines.delete(conn);
  });
  lines.set(conn, end);
  return sent;
}

/**
 * Run one statement on ONE mysql2 connection and return its rows or its OK packet. With `reselect`
 * ({@link buildMysqlReselect}) it runs through the RETURNING emulation ({@link mysqlReturning}).
 * Both the SCP connection adapter and the v1 MySQL driver send their statements here.
 *
 * mysql2 writes the values into the SQL it puts on a failure (`sql`): the failure gets the statement with
 * its placeholders instead.
 */
export async function runMysqlStatement(conn: MysqlQueryLike, sql: string, params: readonly unknown[], reselect: MysqlReselect | null, decoding?: RowDecoding): Promise<unknown> {
  const on: MysqlQueryLike = decoding === undefined
    ? conn
    : { query: (text, values) => conn.query({ sql: text as string, typeCast: serverTextCast }, values), destroy: () => conn.destroy() };
  try {
    return await inTurn<unknown>(conn, reselect !== null, async () =>
      reselect === null ? (await on.query(sql, params as unknown[]))[0] : mysqlReturning(on, reselect, params));
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'sql' in error) Reflect.set(error, 'sql', sql);
    throw error;
  }
}

/**
 * Has MySQL undone the whole transaction of `conn`, in which a statement failed with `error`? A deadlock (1213) does; a
 * lock that took too long (1205) does where the server is set to.
 */
export async function mysqlTransactionEnded(conn: MysqlQueryLike, error: unknown): Promise<boolean> {
  const { errno } = error as { errno?: unknown };
  if (errno !== 1205) return errno === 1213;
  const [rows] = await conn.query('SELECT @@innodb_rollback_on_timeout AS ends');
  return Number((rows as { ends: unknown }[])[0].ends) === 1;
}

/** One leased mysql2 connection as an {@link AsyncConnection}. */
class MysqlConnection implements AsyncConnection {
  constructor(private readonly conn: MysqlPoolConnLike) {}

  async execute(sql: string, params: readonly unknown[], decoding?: RowDecoding): Promise<Rows> {
    const result = await runMysqlStatement(this.conn, sql, params, buildMysqlReselect(sql), decoding);
    return (Array.isArray(result) ? result : []) as Rows;
  }

  async run(sql: string, params: readonly unknown[]): Promise<RunInfo> {
    const result = (await runMysqlStatement(this.conn, sql, params, null)) as { affectedRows?: number; insertId?: number } | undefined;
    return { changes: result?.affectedRows ?? 0, lastInsertRowid: result?.insertId ?? 0 };
  }

  transactionEnded(error: unknown): Promise<boolean> {
    return mysqlTransactionEnded(this.conn, error);
  }

  release(destroy: boolean): void {
    if (destroy) this.conn.destroy();
    else this.conn.release();
  }
}

/**
 * Take a connection of a mysql2 pool. mysql2 waits for a free one without limit: `limitMillis` bounds the wait, and a
 * connection that arrives after it is released. `hint` is added to the message of the failure.
 */
export function takeMysqlConnection<C extends { release(): void }>(
  pool: { getConnection(): Promise<C> },
  limitMillis?: number,
  hint?: string,
): Promise<C> {
  const pending = pool.getConnection();
  if (limitMillis === undefined) return pending;
  return new Promise<C>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.then((late) => late.release(), () => undefined);
      reject(new Error(`timeout exceeded when trying to get a connection (${limitMillis} ms)${hint === undefined ? '' : `. ${hint}`}`));
    }, limitMillis);
    pending.then(
      (c) => { clearTimeout(timer); resolve(c); },
      (e: unknown) => { clearTimeout(timer); reject(e); },
    );
  });
}

/**
 * Adapt a mysql2/promise `Pool` to the {@link AsyncConnectionPool} contract — `acquire` checks out
 * an owned connection, `release` returns it (or `destroy`s a poisoned one). Feed this to
 * `withTransactionAsync` for per-execution connection ownership.
 *
 * `acquireTimeoutMillis` (the C3 `connectTimeoutMillis`) bounds the wait for a free connection
 * ({@link takeMysqlConnection}).
 */
export function mysqlConnectionPool(pool: MysqlOwnedPoolLike, acquireTimeoutMillis?: number): AsyncConnectionPool {
  return {
    async acquire() {
      return new MysqlConnection(await takeMysqlConnection(pool, acquireTimeoutMillis));
    },
    async release(conn, destroy) {
      if (conn instanceof MysqlConnection) conn.release(destroy === true);
    },
  };
}

// ── Phase C (#87): driver POOL FACTORIES — sizing/keepAlive applied at construction ───────────
//
// `buildRoutingConfig` (connection-routing.ts) OWNS pool construction so the C3 config's CONSTRUCTION
// knobs — pool sizing (`minPool`/`maxPool`) + `keepAlive`/`keepAliveInitialDelayMillis` — reach the
// real driver at `new pg.Pool({ max, … })` / `mysql2.createPool({ connectionLimit, … })` time (a
// pre-built pool can no longer accept them). These factories map a {@link ResolvedConnectionConfig}
// to the driver's pool options and return the owned-connection {@link AsyncConnectionPool} adapter +
// a closer. The configured sizing is thus the SOLE source of the pool cap. Session knobs
// (queryTimeout/searchPath/charset) are layered separately by `configuredPool` on checkout.

/** A pg `Pool` the factory constructs: owned-connection surface + `end()` (the closer). */
export type PgOwnedPoolWithEnd = PgOwnedPoolLike & { end(): Promise<void>; on(event: 'error', listener: (err: Error) => void): unknown };

/** The `pg` module surface the pool factory needs: an OWNED-connection `Pool` ctor + `types`. */
export interface PgFactoryModuleLike {
  Pool: new (config: Record<string, unknown>) => PgOwnedPoolWithEnd;
  types: PgTypesLike;
}

/**
 * A {@link PoolFactory} for `pg`: constructs a `new pg.Pool(...)` from a {@link ResolvedConnectionConfig},
 * applying the pool SIZING (`max` = `maxPool`, `min` = `minPool`) and `keepAlive` /
 * `keepAliveInitialDelayMillis` AT CONSTRUCTION — the config is the sole source of the cap. Connection
 * params (host/port/database/user/password) also flow from the config. Registers the read-path de-box
 * type parsers (issue #59, global, idempotent) once. Returns the owned-connection adapter + closer.
 *
 * `role` is accepted for the reader/writer replica split; the caller may vary host per role via the
 * config it passes. `Pool` is the `pg.Pool` ctor (peer dep, passed in — this module imports no driver).
 */
export function pgPoolFactory(pg: PgFactoryModuleLike): PoolFactory {
  return (config: ResolvedConnectionConfig, _role: 'reader' | 'writer'): { pool: AsyncConnectionPool; close: PoolCloser } => {
    configurePgDeboxTypeParsers(pg.types);
    const pool = new pg.Pool({
      ...(config.host !== undefined ? { host: config.host } : {}),
      ...(config.port !== undefined ? { port: config.port } : {}),
      ...(config.database !== undefined ? { database: config.database } : {}),
      ...(config.user !== undefined ? { user: config.user } : {}),
      ...(config.password !== undefined ? { password: config.password } : {}),
      // SIZING (construction knob): the config is the sole source of the cap.
      max: config.maxPool,
      min: config.minPool,
      // pg-pool bounds BOTH a new connection and the wait for a free one with this one limit.
      connectionTimeoutMillis: config.connectTimeoutMillis,
      idleTimeoutMillis: config.idleTimeoutMillis,
      // Server-side statement timeout, sent in the connection startup (no per-statement SET/RESET).
      ...(config.queryTimeout > 0 ? { statement_timeout: config.queryTimeout } : {}),
      // keepAlive (construction knob): TCP keepalive for serverless/long-idle connections.
      keepAlive: config.keepAlive,
      ...(config.keepAlive ? { keepAliveInitialDelayMillis: config.keepAliveInitialDelayMillis } : {}),
    });
    guardIdlePoolErrors(pool, defaultLogger);
    return { pool: pgConnectionPool(pool, config), close: () => pool.end() };
  };
}

/** A mysql2 `Pool` the factory constructs: owned-connection surface + `end()` (the closer). */
export type MysqlOwnedPoolWithEnd = MysqlOwnedPoolLike & {
  end(): Promise<void>;
  /** A connection became idle, or stopped being idle. A pool without it closes its idle connections itself (`idleTimeout`). */
  on?(event: 'release' | 'acquire', listener: (conn: { destroy(): void }) => void): unknown;
};

/**
 * The `mysql2` options that say where and how to connect, and how values arrive: the connection target,
 * {@link Mysql2ConnectionOptions}, and the read-path de-box ({@link mysqlDeboxPoolOptions}). The v1 driver
 * (`src/drivers/mysql.ts`) and {@link mysqlPoolFactory} both build their pools on it and add their sizing.
 *
 * `ssl` is copied because `mysql2` writes `rejectUnauthorized` into the object it is given.
 */
export function mysqlConnectionOptions(
  config: Pick<ResolvedConnectionConfig, 'host' | 'port' | 'database' | 'user' | 'password' | 'mysql2'>,
): Record<string, unknown> {
  const { ssl, serverPublicKey, allowPublicKeyRetrieval } = config.mysql2 ?? {};
  return {
    ...(config.host !== undefined ? { host: config.host } : {}),
    ...(config.port !== undefined ? { port: config.port } : {}),
    ...(config.database !== undefined ? { database: config.database } : {}),
    ...(config.user !== undefined ? { user: config.user } : {}),
    ...(config.password !== undefined ? { password: config.password } : {}),
    // @implements FR-502
    ...(ssl !== undefined ? { ssl: typeof ssl === 'string' ? ssl : { ...ssl } } : {}),
    ...(serverPublicKey !== undefined ? { serverPublicKey } : {}),
    ...(allowPublicKeyRetrieval !== undefined ? { allowPublicKeyRetrieval } : {}),
    ...mysqlDeboxPoolOptions,
  };
}

/**
 * Close a connection of a mysql2 pool that nobody has used for `millis`. mysql2 does so only while it also keeps fewer
 * idle connections than the pool may open (`maxIdle`), and closes the others at once.
 */
export function closeWhenIdle(pool: Pick<MysqlOwnedPoolWithEnd, 'on'>, millis: number): void {
  const timers = new WeakMap<object, NodeJS.Timeout>();
  pool.on?.('release', (conn) => void timers.set(conn, setTimeout(() => conn.destroy(), millis).unref()));
  pool.on?.('acquire', (conn) => clearTimeout(timers.get(conn)));
}

/**
 * A {@link PoolFactory} for `mysql2/promise`: constructs a `mysql2.createPool(...)` from a
 * {@link ResolvedConnectionConfig}, applying the pool SIZING (`connectionLimit` = `maxPool`) +
 * `enableKeepAlive` / `keepAliveInitialDelay` AT CONSTRUCTION (the config is the sole source of the
 * cap) on top of {@link mysqlConnectionOptions}. Returns the owned-connection adapter + closer.
 *
 * NB: mysql2 has no `min` idle floor — `minPool` is a no-op there (a documented per-driver deviation;
 * the SIZING CAP that matters — `maxPool` → `connectionLimit` — is honored). `createPool` is the
 * `mysql2/promise` factory (peer dep, passed in).
 */
export function mysqlPoolFactory(mysql2: { createPool(config: Record<string, unknown>): MysqlOwnedPoolWithEnd }): PoolFactory {
  return (config: ResolvedConnectionConfig, _role: 'reader' | 'writer'): { pool: AsyncConnectionPool; close: PoolCloser } => {
    const pool = mysql2.createPool({
      ...mysqlConnectionOptions(config),
      // SIZING (construction knob): connectionLimit = maxPool (the sole source of the cap).
      connectionLimit: config.maxPool,
      connectTimeout: config.connectTimeoutMillis,
      ...(config.idleTimeoutMillis > 0 ? { idleTimeout: config.idleTimeoutMillis } : {}),
      // keepAlive (construction knob).
      enableKeepAlive: config.keepAlive,
      ...(config.keepAlive ? { keepAliveInitialDelay: config.keepAliveInitialDelayMillis } : {}),
    });
    if (config.idleTimeoutMillis > 0) closeWhenIdle(pool, config.idleTimeoutMillis);
    const acquireTimeout = config.connectTimeoutMillis > 0 ? config.connectTimeoutMillis : undefined; // 0 ⇒ no limit
    return { pool: mysqlConnectionPool(pool, acquireTimeout), close: () => pool.end() };
  };
}
