/**
 * litedbmodel v2 SCP — the pooled PG / MySQL connections of the async execution seam (#40).
 *
 * Concurrent executions each check out a DISTINCT pooled connection, so requests that run at the same time
 * do not wait for each other. The statements of ONE generated operation run one after the other. These
 * factories adapt a `pg.Pool` / `mysql2` pool to {@link AsyncConnectionPool}; the statements they receive
 * are rendered already (`$N` for postgres, `?` for MySQL) and their params flat.
 *
 * `pg` / `mysql2` are optional peer dependencies loaded dynamically — importing this module does not
 * force either into a consumer that only uses the sync better-sqlite3 conformance path.
 */

import { append } from '../../append';
import type { AsyncConnection, AsyncConnectionPool, CellParser, RowRecord, Rows } from '../exec-context';
import { bitCell, bitsReader } from '../coltype';
import type { PostgresSslOptions } from '../../types';
import { sessionStatements, type ConnectionConfig, type ResolvedConnectionConfig, type PoolFactory, type PoolCloser } from '../connection-routing';
import { deleteReturning, MYSQL_ER_DUP_ENTRY, type Bound, type KeyRead, type MysqlKeys } from './mysql-returning';
import { writeScales } from './json-array';
import { LeasedClientGuard, guardIdlePoolErrors, pgInTransaction, waitForConnection, type LeasedClientLike } from '../../connection-errors';
import { PREPARES, queryPg, type PgQueryable, type PgReadOptions } from '../../drivers/pg-statement';
import { defaultLogger, type Logger } from '../../drivers/types';
import { closeAfterRequestConnections } from '../../RequestScope';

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

/** PG type OIDs for the integer family, the date/time family with its arrays, and JSON. */
// @implements COL-2, COL-3
const PG_OID = { INT2: 21, INT4: 23, INT8: 20, DATE: 1082, TIMESTAMP: 1114, TIMESTAMPTZ: 1184, TIME: 1083, TIMETZ: 1266, JSON: 114, JSONB: 3802, TEXT_ARRAY: 1009, DATE_ARRAY: 1182, TIMESTAMP_ARRAY: 1115, TIMESTAMPTZ_ARRAY: 1185 } as const;

/** The minimal `pg.types` surface: the parser of an OID, and the registration of one. */
// @implements COL-2
export interface PgTypesLike {
  getTypeParser(oid: number): (value: string) => unknown;
  setTypeParser(oid: number, parser: (value: string) => unknown): void;
}

/** Keeps the text of the driver. */
export const asString = (v: string): string => v;
/** Reads an integer column. */
export const asBigInt = (v: string): bigint => BigInt(v);

/** The arrays whose elements `pg` makes a `Date` of, in the time zone of the process. */
// @implements COL-2, COL-8
const PG_TIME_ARRAYS: ReadonlySet<number> = new Set([PG_OID.DATE_ARRAY, PG_OID.TIMESTAMP_ARRAY, PG_OID.TIMESTAMPTZ_ARRAY]);

/** The parsers that give a value as its column is declared. */
// @implements COL-2, COL-3, COL-8
const PG_DECLARED: ReadonlyMap<number, (text: string) => unknown> = new Map<number, (text: string) => unknown>([
  ...[PG_OID.INT2, PG_OID.INT4, PG_OID.INT8].map((oid) => [oid, asBigInt] as const),
  ...[PG_OID.DATE, PG_OID.TIMESTAMP, PG_OID.TIMESTAMPTZ, PG_OID.TIME, PG_OID.TIMETZ].map((oid) => [oid, asString] as const),
]);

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

// @implements COL-2, COL-3, COL-8
export function configurePgDeboxTypeParsers(types: PgTypesLike): void {
  // An INTEGER column must arrive in bc's `int` value model, which on the TS plane is a BigInt. `pg`'s
  // defaults hand back a JS number for int2/int4 and a string for int8, and bc classifies a JS number as
  // FLOAT — so a column declared `Int` failed its outType check with `expected int, got float` on every
  // read. The OID says the column is an integer, so nothing is guessed from the value: a REAL column
  // whose value happens to be integral still arrives as a float. sqlite gets the same guarantee from
  // better-sqlite3's `safeIntegers`, MySQL from {@link mysqlReader}.
  for (const [oid, parse] of PG_DECLARED) types.setTypeParser(oid, parse);
  // An array of dates or times as the texts of its elements, as a column of one is its text.
  for (const oid of PG_TIME_ARRAYS) types.setTypeParser(oid, types.getTypeParser(PG_OID.TEXT_ARRAY));
}

/**
 * The `mysql2` pool options the read-path de-box (issue #59) requires: `supportBigNumbers` +
 * `bigNumberStrings` so BIGINT arrives as an EXACT string (→ bigint; a plain number would already
 * have rounded it), and `dateStrings` so the DATE/TIMESTAMP/DATETIME family arrives as its native
 * textual string (→ the `date→string` outType, NOT a JS Date). Spread into `mysql.createPool(...)`.
 */
// @implements COL-2, COL-3, COL-8
export const mysqlDeboxPoolOptions = {
  supportBigNumbers: true,
  bigNumberStrings: true,
  dateStrings: true,
} as const;

/** Asked of each statement, for a pool the application opened without it: mysql2 rounds an integer over 2^53 otherwise. */
// @implements COL-3
const EXACT_INTEGERS = { supportBigNumbers: true, bigNumberStrings: true } as const;

/**
 * `conn`, whose reads give an integer as a `bigint`, the bytes of a BIT as such ({@link bitCell}) and, with `jsonAsText`, a
 * JSON document as its text. The type of the column decides, never the value: a DOUBLE that holds a whole number stays a number.
 * The columns are read as one, after the driver: a `typeCast` of mysql2 is called for every value of every row.
 */
// @implements COL-3, COL-8, GEN-12
export function mysqlReader(conn: MysqlPoolConnLike | MysqlQueryLike, jsonAsText = false): MysqlQueryLike {
  const send = conn.query.bind(conn) as (config: MysqlQueryConfig, values?: unknown[]) => Promise<[unknown, unknown]>;
  return {
    query: async (sql, values) => {
      const answer = await send(jsonAsText ? { sql, ...EXACT_INTEGERS, typeCast: jsonText } : { sql, ...EXACT_INTEGERS }, values);
      parseCells(...answer);
      return answer;
    },
    destroy: () => conn.destroy(),
  };
}

/** Of a CALL, `rows` and `columns` are those of each of its results; what is no read has no columns. */
// @implements COL-3
function parseCells(rows: unknown, columns: unknown): void {
  if (!Array.isArray(rows) || !Array.isArray(columns) || rows.length === 0) return;
  if (columns.some((of) => of === undefined || Array.isArray(of))) return rows.forEach((of, i) => parseCells(of, columns[i]));
  // Of two columns of one name, the row has the later.
  for (const [name, column] of new Map((columns as MysqlColumnLike[]).map((c) => [c.name, c]))) {
    const parse = mysqlCellParser(column);
    if (parse === asString || parse === asItIs) continue;
    for (const row of rows as Rows) if (row[name] !== null) row[name] = parse(row[name] as never);
  }
}

/** A JSON document as its text, which MySQL sends as UTF-8 and calls binary. */
// @implements GEN-12
const jsonText = (field: { readonly type: string; string(encoding?: string): string | null }, next: () => unknown): unknown => (field.type === 'JSON' ? field.string('utf8') : next());

// ── Phase A (#75): OWNED-connection pool adapters — the per-execution-ownership substrate ─────
//
// A statement outside a transaction is acquire-run-release on the pool. A TRANSACTION needs ONE owned connection
// held across BEGIN…COMMIT — the
// `AsyncConnectionPool` contract (`../exec-context`). These adapters expose a pg / mysql2 pool as
// that owned-connection pool so `withTransactionAsync` pins one connection per tx and concurrent
// transactions never share a connection.

/** A pg `Pool` that hands out an owned `PoolClient` (`connect()` → `release()`). */
// @implements REQ-2
export interface PgOwnedPoolLike {
  connect(): Promise<PgPoolClientLike>;
}
/** The pg `PoolClient`: parameterized `query`, and `release(destroy?)` back to the pool. */
// @implements TX-5
export interface PgPoolClientLike extends LeasedClientLike, PgQueryable {
  /** The parser `query` uses for a column type (`pg`'s `Client`). */
  getTypeParser?(oid: number, format?: string): (value: string) => unknown;
  /** What the server last said: `'I'` outside a transaction, `'T'` or `'E'` in one. An older `pg` does not keep it. */
  getTransactionStatus?(): string | null;
  release(destroy?: Error | boolean): void;
}

/** Each row of `rows`, a list of cells, made into what `record` makes of it, in the place of it. */
function modelsOf(rows: Rows, record: RowRecord, columns: readonly { readonly name: string }[], parse: readonly CellParser[]): Rows {
  const make = record.ofCells(columns.map((c) => c.name), parse) as (cells: unknown) => Rows[number];
  for (let i = 0; i < rows.length; i++) rows[i] = make(rows[i]);
  return rows;
}

/** The rows as the text of their cells, which a {@link RowRecord} is made of. */
const CELLS_AS_TEXT: PgReadOptions = { rowMode: 'array', types: { getTypeParser: () => asString } };

type PgParsing = Pick<PgPoolClientLike, 'getTypeParser'>;
const pgParserOf = (client: PgParsing) => (oid: number, format?: string): ((value: string) => unknown) =>
  PG_DECLARED.get(oid) ?? client.getTypeParser!(PG_TIME_ARRAYS.has(oid) ? PG_OID.TEXT_ARRAY : oid, format);


/** Reads a JSON document, and each time of an array, as its text. Per query: `pg`'s own parsers are the whole process's. */
// @implements COL-8
export function pgJsonAsText(client: PgParsing): PgReadOptions | undefined {
  const parserOf = pgParserOf(client);
  const textOf = (oid: number, format?: string) => (oid === PG_OID.JSON || oid === PG_OID.JSONB ? asString : parserOf(oid, format));
  return client.getTypeParser && { types: { getTypeParser: textOf } };
}

/** Adapt a pg `PoolClient` to the {@link AsyncConnection} seam (one owned connection). */
// @implements TX-13
function pgConnection(client: PgPoolClientLike, prepares: boolean): AsyncConnection {
  const parserOf = pgParserOf(client);
  const jsonAsText = pgJsonAsText(client);
  return {
    async execute(sql, params, as) {
      if (as?.record !== undefined) {
        const { rows, fields } = await queryPg(client, sql, params as unknown[], prepares, CELLS_AS_TEXT);
        // `pg` reads a type it has no parser for as its text.
        const text = client.getTypeParser!(0);
        const parse = fields!.map(({ dataTypeID }) => bitsReader(dataTypeID) ?? parserOf(dataTypeID)).map((p) => (p === text ? asString : p));
        return modelsOf(rows, as.record, fields!, parse);
      }
      const r = await queryPg(client, sql, params as unknown[], prepares, as?.json === 'text' && jsonAsText ? jsonAsText : undefined);
      return r.rows as Rows;
    },
    async run(sql, params) {
      const { rowCount, command } = await queryPg(client, sql, params as unknown[], prepares);
      const changes = rowCount ?? 0;
      return command === 'ROLLBACK' ? { changes, lastInsertRowid: 0, command } : { changes, lastInsertRowid: 0 };
    },
    inTransaction: () => pgInTransaction(client),
  };
}

/**
 * A connection that tells `logger` of its statements as the v1 drivers do: `SQL: <sql>` (debug) before each, and
 * `Query failed: <sql>` (error) with the failure. The pool adapters of both drivers hand out their connections in it
 * when they are given a logger, and the connections as they are otherwise (no work per statement).
 */
// @implements CONF-3
function loggedConnection(conn: AsyncConnection, logger: Logger): AsyncConnection {
  const logged = async <T>(sql: string, params: readonly unknown[], send: () => Promise<T>): Promise<T> => {
    logger.debug(`SQL: ${sql}`, params);
    try {
      return await send();
    } catch (error) {
      logger.error(`Query failed: ${sql}`, error);
      throw error;
    }
  };
  return {
    ...conn,
    execute: (sql, params, as) => logged(sql, params, () => conn.execute(sql, params, as)),
    run: (sql, params) => logged(sql, params, () => conn.run(sql, params)),
  };
}

/**
 * Adapt a pg `Pool` to the {@link AsyncConnectionPool} contract — `acquire` checks out an owned
 * `PoolClient`, `release` returns it (destroyed on a poisoned tx). Feed this to
 * `withTransactionAsync` for per-execution connection ownership. A given `logger` receives the statements
 * ({@link loggedConnection}); it, or the `defaultLogger`, the errors of a leased client. Each client's
 * connection is made at its first lease and handed out at every later one.
 */
// @implements TX-4, TX-5, CONF-13
export function pgConnectionPool(pool: PgOwnedPoolLike, logger?: Logger, { preparedStatements = PREPARES }: Pick<ConnectionConfig, 'preparedStatements'> = {}): AsyncConnectionPool {
  type Lease = { readonly client: PgPoolClientLike; readonly conn: AsyncConnection; readonly guard: LeasedClientGuard };
  const byClient = new WeakMap<PgPoolClientLike, Lease>();
  const byConn = new WeakMap<AsyncConnection, Lease>();
  return {
    async acquire() {
      const client = await pool.connect();
      let lease = byClient.get(client);
      if (lease === undefined) {
        const conn = logger === undefined ? pgConnection(client, preparedStatements) : loggedConnection(pgConnection(client, preparedStatements), logger);
        lease = { client, conn, guard: new LeasedClientGuard(client, logger ?? defaultLogger) };
        byClient.set(client, lease);
        byConn.set(conn, lease);
      }
      // pg-pool detaches its idle 'error' listener while the client is leased: receive it here.
      lease.guard.lease();
      return lease.conn;
    },
    async release(conn, destroy) {
      const lease = byConn.get(conn);
      lease?.client.release(lease.guard.settle(destroy === true));
    },
  };
}

/** A mysql2/promise `Pool` that hands out an owned connection (`getConnection()` → `release()`). */
// @implements REQ-2
export interface MysqlOwnedPoolLike {
  getConnection(): Promise<MysqlPoolConnLike>;
}
/** A mysql2 query with options of its own. */
// @implements GEN-12
export interface MysqlQueryConfig {
  sql: string;
  supportBigNumbers: true;
  bigNumberStrings: true;
  typeCast?: true | typeof jsonText;
  rowsAsArray?: true;
}
/** A mysql2/promise pooled connection: `query`, and `release()` back to the pool. */
// @implements TX-4
export interface MysqlPoolConnLike {
  /** The server connection mysql2/promise wraps (a new wrapper each time it is taken). */
  readonly connection?: object;
  query(sql: string | MysqlQueryConfig, values?: unknown[]): Promise<[unknown, unknown]>;
  release(): void;
  destroy(): void;
}

/** What {@link mysqlStatement} runs on: a mysql2/promise connection. `destroy` closes one whose transaction may still be open. */
// @implements CRUD-4-1
export interface MysqlQueryLike {
  query(sql: string, values?: unknown[]): Promise<[unknown, unknown]>;
  destroy(): void;
}

/**
 * Run a write on ONE mysql2 connection, inside its transaction, and return the keys of the rows it wrote as `keys` says
 * ({@link MysqlKeys}). Nothing to read and no insert id: one row of no column, that a row was written.
 *
 * This is the ONE executor in TypeScript: the SCP connection adapter ({@link mysqlConnectionPool}) and the MySQL driver of
 * DBModel (`src/drivers/mysql.ts`) both run it.
 */
// @implements CRUD-4-1
export async function mysqlReturning(conn: MysqlQueryLike, sql: string, params: readonly unknown[], keys: MysqlKeys): Promise<Rows> {
  const read = async (r: KeyRead, bound: readonly unknown[]): Promise<Rows> => (await conn.query(r.sql + r.tail, bound as unknown[]))[0] as Rows;
  const send = async (text: string, bound: readonly unknown[]): Promise<{ affectedRows: number; insertId: number | string }> => (await conn.query(text, bound as unknown[]))[0] as never;
  const write = (bound: readonly unknown[]) => send(sql, bound);
  const checked = (rows: Rows, affected: number): Rows => {
    if (keys.counted && rows.length !== affected) throw new Error(`MySQL: the write wrote ${affected} row(s), and ${rows.length} key(s) were read: '${sql.slice(0, 60)}…'`);
    return rows;
  };
  if (keys.before !== null) {
    const rows = await read(keys.before, keys.before.params);
    return rows.length === 0 ? rows : checked(rows, (await write(params)).affectedRows);
  }
  if (keys.anchorSql !== '') await conn.query(keys.anchorSql);
  /** @returns `null`: a duplicate key, and nothing is written. */
  const insert = async (of: readonly unknown[], own: Bound = { sql, params: [...params, ...of] }, after: KeyRead | null = keys.after && { ...keys.after, params: [...keys.after.params, ...of] }): Promise<Rows | null> => {
    let wrote: Awaited<ReturnType<typeof write>>;
    try {
      wrote = await send(own.sql, own.params);
    } catch (e) {
      if (keys.skipsDuplicate && (e as { errno?: number }).errno === MYSQL_ER_DUP_ENTRY) return null; // Only the statement is rolled back.
      throw e;
    }
    if (keys.duplicates !== null && wrote.affectedRows === 0) return []; // It left out every record.
    const id = BigInt(wrote.insertId); // past 2^53 mysql2 gives it as text
    if (after !== null) return checked(await read(after, keys.anchorSql === '' ? after.params : [id]), wrote.affectedRows);
    return [keys.idColumn === '' ? {} : { [keys.idColumn]: id }];
  };
  if (keys.duplicates === null) return (await insert([])) ?? [];
  const some = keys.some;
  /** Writes the records from `from` to `to`, numbered from 1, but those of `without`. */
  const range = async (from: number, to: number, without: readonly number[]): Promise<Rows | null> => {
    if (some === undefined) return insert([from, to, JSON.stringify(without)]);
    const left = new Set(without);
    const of = Array.from({ length: to - from + 1 }, (_, i) => from - 1 + i).filter((i) => !left.has(i + 1));
    return of.length === 0 ? [] : insert([], some.write(of), some.after(of) ?? keys.after);
  };
  const last = some?.count ?? 0xffffffff;
  const whole = some === undefined ? await range(1, last, []) : await insert([]);
  if (whole !== null) return whole;
  const [{ text }] = await read(keys.duplicates, []);
  // In their order, a record is left out for a key of a row, or of a record that is not left out.
  const [found, leftOut, taken] = [[] as number[], [] as number[], new Set<string>()];
  for (const r of text === null ? [] : ((some === undefined ? await conn.query(writeScales(text as string, [params[0]]), [params[0]]) : await conn.query((text as string).replace('{rows}', () => some.rows.sql), some.rows.params as unknown[]))[0] as Rows)) {
    const own = String(r.keys).split(',');
    if (Number(r.found) === 1) found.push(Number(r.n));
    if (Number(r.found) === 1 || own.some((k) => taken.has(k))) leftOut.push(Number(r.n));
    else own.forEach((k) => taken.add(k));
  }
  const rest = leftOut.length === 0 ? null : await range(1, last, leftOut);
  if (rest !== null) return rest;
  // One is a duplicate by an index that was left out, or of a row written meanwhile.
  const n = some?.count ?? (((await conn.query('SELECT JSON_LENGTH(?) AS n', [params[0]]))[0] as Rows)[0].n);
  const out: Rows = [];
  const left: [number, number][] = [];
  const halve = (from: number, to: number): void => {
    const middle = Math.floor((from + to) / 2);
    if (from < to) left.push([middle + 1, to], [from, middle]);
  };
  halve(1, Number(n));
  while (left.length > 0) {
    const [from, to] = left.pop()!;
    const rows = await range(from, to, found);
    if (rows !== null) append(out, rows);
    else halve(from, to);
  }
  return out;
}

/** The OK packet's "a transaction is open" status bit (`mysql2/lib/constants/server_status.js`). */
// @implements CRUD-4
const SERVER_STATUS_IN_TRANS = 1;

/**
 * Run a `DELETE … RETURNING` of the application's own SQL ({@link deleteReturning}); `undefined`: it is another statement. It
 * is run outside a transaction, too: its read and its write are then in one of their own. The server says which it is. A
 * connection on which that one could not be ended is closed, and the caller is given the first failure.
 */
// @implements RAW-2-1, TX-4
export async function mysqlDeleteReturning(conn: MysqlQueryLike, sql: string, params: readonly unknown[]): Promise<Rows | undefined> {
  const own = deleteReturning(sql, params);
  if (own === undefined) return undefined;
  const run = (): Promise<Rows> => mysqlReturning(conn, own.sql, params, own.keys);
  const [{ serverStatus }] = (await conn.query('DO 0')) as unknown as [{ serverStatus: number }];
  if ((serverStatus & SERVER_STATUS_IN_TRANS) !== 0) return run();
  const end = (sql: string): Promise<unknown> =>
    conn.query(sql).catch((e: unknown) => {
      conn.destroy();
      throw e;
    });
  await conn.query('BEGIN');
  const rows = await run().catch(async (e: unknown) => {
    await end('ROLLBACK').catch(() => undefined);
    throw e;
  });
  await end('COMMIT');
  return rows;
}

/**
 * mysql2 writes the values into the statement it puts on a failure (`sql`): give the failure `sql`, the
 * statement with its placeholders, instead.
 */
// @implements SEC-2
function failureWithoutValues(error: unknown, sql: string): unknown {
  if (typeof error === 'object' && error !== null && 'sql' in error) Reflect.set(error, 'sql', sql);
  return error;
}

/** What one statement sent to MySQL answered: its rows, or what a write that returns none did. */
// @implements CRUD-4-1
export type MysqlAnswer = { readonly rows: Rows } | { readonly changes: number; readonly insertId: number };

/**
 * Send one statement to a mysql2 connection: the ONE place TypeScript does (the v1 MySQL driver,
 * `src/drivers/mysql.ts`, and the SCP connection adapter, {@link mysqlConnectionPool}). A write given the keys
 * of the rows it writes (`keys`) runs through {@link mysqlReturning}; `null`: no rows are asked of it. A failure carries the statement with its
 * placeholders ({@link failureWithoutValues}). `reader` is the connection the statement runs on.
 */
// @implements CRUD-4-1
export async function mysqlStatement(sql: string, params: readonly unknown[], keys: MysqlKeys | null | undefined, reader: MysqlQueryLike): Promise<MysqlAnswer> {
  try {
    const written = keys === null ? undefined : keys === undefined ? await mysqlDeleteReturning(reader, sql, params) : await mysqlReturning(reader, sql, params, keys);
    if (written !== undefined) return { rows: written };
    const [result] = await reader.query(sql, params as unknown[]);
    if (Array.isArray(result)) return { rows: result as Rows };
    const h = result as { affectedRows?: number; insertId?: number };
    return { changes: h?.affectedRows ?? 0, insertId: h?.insertId ?? 0 };
  } catch (error) {
    throw failureWithoutValues(error, sql);
  }
}

/** TINYINT to BIGINT, as mysql2 numbers them in the columns of a result. DECIMAL, DOUBLE and FLOAT are no integers, whatever their values look like. */
const MYSQL_INT_COLUMNS: ReadonlySet<number> = new Set([1, 2, 3, 8, 9]);
/** DECIMAL, the types of a date or a time, and those of a text: mysql2 gives their text. */
const MYSQL_TEXT_COLUMNS: ReadonlySet<number> = new Set([0, 246, 7, 10, 11, 12, 15, 247, 248, 249, 250, 251, 252, 253, 254]);
const MYSQL_UNSIGNED = 32;
const MYSQL_BINARY_CHARSET = 63;
const MYSQL_BIT = 16;

/** An unsigned integer may be past those of the library: the conversion of the column looks at it. */
const asUnsigned: CellParser = (cell) => BigInt(cell);
const asItIs: CellParser = (cell) => cell;

/** What gives the value of a cell of the column, as mysql2 read it. */
function mysqlCellParser({ columnType, characterSet, flags }: MysqlColumnLike): CellParser {
  if (MYSQL_INT_COLUMNS.has(columnType)) return (flags & MYSQL_UNSIGNED) === 0 ? asBigInt : asUnsigned;
  if (MYSQL_TEXT_COLUMNS.has(columnType) && (characterSet !== MYSQL_BINARY_CHARSET || columnType < 247)) return asString;
  return columnType === MYSQL_BIT ? bitCell : asItIs;
}

/** What a result says of a column (`mysql2`'s `ColumnDefinition`). */
interface MysqlColumnLike {
  readonly name: string;
  readonly columnType: number;
  readonly characterSet: number;
  readonly flags: number;
}

/**
 * Adapt a mysql2 pooled connection to the {@link AsyncConnection} seam (one owned connection).
 *
 * `execute` of a write with `as.keys` gives the keys of the rows it wrote ({@link mysqlReturning}).
 */
// @implements CRUD-4, TX-13
function mysqlConnection(conn: MysqlPoolConnLike): AsyncConnection {
  return {
    async execute(sql, params, as) {
      if (as?.record !== undefined) {
        let columns: readonly MysqlColumnLike[] = [];
        const reader: MysqlQueryLike = {
          query: async (text, values) => {
            const answer = await conn.query({ sql: text, ...EXACT_INTEGERS, typeCast: true, rowsAsArray: true }, values);
            columns = answer[1] as readonly MysqlColumnLike[];
            return answer;
          },
          destroy: () => conn.destroy(),
        };
        const { rows } = (await mysqlStatement(sql, params, as.keys, reader)) as { rows: Rows };
        return modelsOf(rows, as.record, columns, columns.map(mysqlCellParser));
      }
      const reader = mysqlReader(conn, as?.json === 'text');
      const answer = await mysqlStatement(sql, params, as?.keys, reader);
      return 'rows' in answer ? answer.rows : [];
    },
    async run(sql, params) {
      const answer = await mysqlStatement(sql, params, null, conn);
      return 'rows' in answer ? { changes: 0, lastInsertRowid: 0 } : { changes: answer.changes, lastInsertRowid: answer.insertId };
    },
    transactionEnded: (error) => mysqlTransactionEnded(conn, error),
    commitsFirst: true,
  };
}

/**
 * Has MySQL undone the whole transaction of `conn`, in which a statement failed with `error`? A deadlock (1213) does; a
 * lock that took too long (1205) does where the server is set to.
 */
// @implements TX-13
export async function mysqlTransactionEnded(conn: MysqlQueryLike, error: unknown): Promise<boolean> {
  const { errno } = (error ?? {}) as { errno?: unknown };
  if (errno !== 1205) return errno === 1213;
  const [rows] = await conn.query('SELECT @@innodb_rollback_on_timeout AS ends');
  return Number((rows as { ends: unknown }[])[0].ends) === 1;
}

/**
 * Adapt a mysql2/promise `Pool` to the {@link AsyncConnectionPool} contract — `acquire` checks out
 * an owned connection, `release` returns it (or `destroy`s a poisoned one). Feed this to
 * `withTransactionAsync` for per-execution connection ownership.
 *
 * mysql2 waits for a free connection without limit; `acquireTimeoutMillis` (the C3
 * `connectTimeoutMillis`; `undefined` or `0` ⇒ no limit) bounds that wait, and a connection that arrives after it is released.
 * A given `logger` receives the statements ({@link loggedConnection}). Each server connection's connection is made
 * at its first lease and handed out at every later one; each lease gives back the connection mysql2 handed out for it.
 */
// @implements CONF-8, TX-4, CONF-13
export function mysqlConnectionPool(pool: MysqlOwnedPoolLike, acquireTimeoutMillis?: number, logger?: Logger): AsyncConnectionPool {
  type Lease = { readonly conn: AsyncConnection; raw: MysqlPoolConnLike };
  const byServer = new WeakMap<object, Lease>();
  const byConn = new WeakMap<AsyncConnection, Lease>();
  return {
    async acquire() {
      const raw = await waitForConnection(pool.getConnection(), acquireTimeoutMillis, (late) => late.release());
      // mysql2 wraps the server connection anew each time it is taken; each wrapper runs its statements on it
      const server = raw.connection ?? raw;
      let lease = byServer.get(server);
      if (lease === undefined) {
        const conn = logger === undefined ? mysqlConnection(raw) : loggedConnection(mysqlConnection(raw), logger);
        lease = { conn, raw };
        byServer.set(server, lease);
        byConn.set(conn, lease);
      } else lease.raw = raw;
      return lease.conn;
    },
    async release(conn, destroy) {
      const lease = byConn.get(conn);
      if (lease === undefined) return;
      if (destroy === true) lease.raw.destroy();
      else lease.raw.release();
    },
  };
}

/** The server connections whose session ran the statements of their pool. */
// @implements CONF-10, CONF-8
const configured = new WeakSet<object>();

/**
 * Take a connection of `pool`; a server connection taken for the first time runs `session` (its pool's
 * {@link sessionStatements}) first, so each connection runs them once, when it is made, and nothing when it is given
 * back. A connection whose session statement fails is destroyed. The v1 driver (`src/drivers/mysql.ts`) and
 * {@link mysqlPoolFactory} both take their connections through it.
 */
// @implements CONF-10, CONF-8
export async function takeMysqlConnection<C extends { readonly connection?: object; query(sql: string): Promise<unknown>; destroy(): void }>(
  pool: { getConnection(): Promise<C> },
  session: readonly string[],
): Promise<C> {
  const conn = await pool.getConnection();
  if (session.length === 0) return conn;
  // mysql2 wraps the server connection anew each time it is taken
  const server = conn.connection ?? conn;
  if (configured.has(server)) return conn;
  try {
    for (const statement of session) await conn.query(statement);
  } catch (error) {
    conn.destroy();
    throw error;
  }
  configured.add(server);
  return conn;
}

// ── Phase C (#87): driver POOL FACTORIES — sizing/keepAlive applied at construction ───────────
//
// `buildRoutingConfig` (connection-routing.ts) OWNS pool construction so the C3 config's CONSTRUCTION
// knobs — pool sizing (`minPool`/`maxPool`) + `keepAlive`/`keepAliveInitialDelayMillis` — reach the
// real driver at `new pg.Pool({ max, … })` / `mysql2.createPool({ connectionLimit, … })` time (a
// pre-built pool can no longer accept them). These factories map a {@link ResolvedConnectionConfig}
// to the driver's pool options and return the owned-connection {@link AsyncConnectionPool} adapter +
// a closer. The configured sizing is thus the SOLE source of the pool cap. Session knobs
// that PostgreSQL takes at the connection startup (statement_timeout, search_path) are pool options too; the MySQL
// session knobs (charset/queryTimeout) are run by `mysqlPoolFactory` once on each connection, when it is made.

/** A pg `Pool` the factory constructs: owned-connection surface + `end()` (the closer). */
// @implements CONF-4, TX-5-1
export type PgOwnedPoolWithEnd = PgOwnedPoolLike & { end(): Promise<void>; on(event: 'error', listener: (err: Error) => void): unknown };

/** The `pg` module surface the pool factory needs: an OWNED-connection `Pool` ctor + `types`. */
// @implements CONF-8
export interface PgFactoryModuleLike {
  Pool: new (config: Record<string, unknown>) => PgOwnedPoolWithEnd;
  types: PgTypesLike;
}

/**
 * `postgres.ssl` as the `ssl` of `pg`, which then asks for TLS whatever `PGSSLMODE` says and fails on a server
 * without it. `host` is what the certificate is checked against: not every `pg` of the peer range passes it on, and
 * Node.js then checks an IP address as the name `localhost`. `rejectUnauthorized` is written, so `NODE_TLS_REJECT_UNAUTHORIZED` does
 * not turn the check off.
 */
// @implements CONF-5
function pgSslOptions({ ca, cert, key, rejectUnauthorized, verifyIdentity }: PostgresSslOptions, host: string | undefined): Record<string, unknown> {
  return {
    ...(host !== undefined ? { host } : {}),
    ...(ca !== undefined ? { ca } : {}),
    ...(cert !== undefined ? { cert } : {}),
    ...(key !== undefined ? { key } : {}),
    rejectUnauthorized: rejectUnauthorized !== false,
    ...(verifyIdentity === false ? { checkServerIdentity: () => undefined } : {}),
  };
}

/**
 * The `pg` options that say where to connect and what the connection is made with: the connection target, and the
 * `search_path` as an option of the connection startup (no statement is run for it). The v1 driver
 * (`src/drivers/postgres.ts`) and {@link pgPoolFactory} both build their pools on it and add their sizing.
 */
// @implements CONF-8, CONF-5
export function pgConnectionOptions(
  config: Pick<ResolvedConnectionConfig, 'host' | 'port' | 'database' | 'user' | 'password' | 'searchPath' | 'postgres'>,
): Record<string, unknown> {
  return {
    ...(config.host !== undefined ? { host: config.host } : {}),
    ...(config.port !== undefined ? { port: config.port } : {}),
    ...(config.database !== undefined ? { database: config.database } : {}),
    ...(config.user !== undefined ? { user: config.user } : {}),
    ...(config.password !== undefined ? { password: config.password } : {}),
    // libpq's options syntax: a whitespace character or a backslash in a value is preceded by a backslash.
    ...(config.searchPath !== undefined ? { options: `-c search_path=${config.searchPath.replace(/[\s\\]/g, (c) => `\\${c}`)}` } : {}),
    ...(config.postgres?.ssl ? { ssl: pgSslOptions(config.postgres.ssl, config.host) } : {}),
  };
}

/**
 * A {@link PoolFactory} for `pg`: constructs a `new pg.Pool(...)` from a {@link ResolvedConnectionConfig},
 * applying the pool SIZING (`max` = `maxPool`, `min` = `minPool`) and `keepAlive` /
 * `keepAliveInitialDelayMillis` AT CONSTRUCTION — the config is the sole source of the cap. Connection
 * target and the `search_path` come from {@link pgConnectionOptions}. Registers the read-path de-box
 * type parsers (issue #59, global, idempotent) once. Returns the owned-connection adapter + closer (which first gives the current request's connections back, `closeAfterRequestConnections`).
 *
 * `role` is accepted for the reader/writer replica split; the caller may vary host per role via the
 * config it passes. `Pool` is the `pg.Pool` ctor (peer dep, passed in — this module imports no driver).
 */
// @implements CONF-8, CONF-11, CONF-4, TX-6, TX-5-1
export function pgPoolFactory(pg: PgFactoryModuleLike, logger?: Logger): PoolFactory {
  return (config: ResolvedConnectionConfig, _role: 'reader' | 'writer'): { pool: AsyncConnectionPool; close: PoolCloser } => {
    // `pg` sends `client_encoding=UTF8` in every startup and reads text as UTF-8.
    if (config.charset !== undefined && !/^utf-?8$/i.test(config.charset)) {
      throw new Error(`charset '${config.charset}' is not supported on PostgreSQL: the pg driver sends and reads UTF8 only`);
    }
    configurePgDeboxTypeParsers(pg.types);
    const pool = new pg.Pool({
      ...pgConnectionOptions(config),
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
    guardIdlePoolErrors(pool, logger ?? defaultLogger);
    return { pool: pgConnectionPool(pool, logger, config), close: () => closeAfterRequestConnections(() => pool.end()) };
  };
}

/** A mysql2 `Pool` the factory constructs: owned-connection surface + `end()` (the closer) + its connection events. */
// @implements CONF-4, CONF-11
export type MysqlOwnedPoolWithEnd = MysqlOwnedPoolLike & {
  end(): Promise<void>;
  /** A connection became idle (`release`), or stopped being idle (`acquire`). */
  on?(event: 'release' | 'acquire', listener: (conn: { destroy(): void }) => void): unknown;
};

/**
 * Close each connection of a mysql2 pool that nobody has used for `millis`. mysql2's own `idleTimeout` closes
 * idle connections only when `maxIdle` is below `connectionLimit`, and then also the ones over `maxIdle` at once.
 */
// @implements CONF-11
export function closeWhenIdle(pool: Pick<MysqlOwnedPoolWithEnd, 'on'>, millis: number): void {
  const timers = new WeakMap<object, NodeJS.Timeout>();
  pool.on?.('release', (conn) => void timers.set(conn, setTimeout(() => conn.destroy(), millis).unref()));
  pool.on?.('acquire', (conn) => clearTimeout(timers.get(conn)));
}

/**
 * The `mysql2` options that say where and how to connect, and how values arrive: the connection target,
 * {@link Mysql2ConnectionOptions}, and the read-path de-box ({@link mysqlDeboxPoolOptions}). The v1 driver
 * (`src/drivers/mysql.ts`) and {@link mysqlPoolFactory} both build their pools on it and add their sizing.
 *
 * `ssl` is copied because `mysql2` writes `rejectUnauthorized` into the object it is given.
 */
// @implements CONF-2, COL-2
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
    ...(ssl !== undefined ? { ssl: typeof ssl === 'string' ? ssl : { ...ssl } } : {}),
    ...(serverPublicKey !== undefined ? { serverPublicKey } : {}),
    ...(allowPublicKeyRetrieval !== undefined ? { allowPublicKeyRetrieval } : {}),
    ...mysqlDeboxPoolOptions,
  };
}

/**
 * A {@link PoolFactory} for `mysql2/promise`: constructs a `mysql2.createPool(...)` from a
 * {@link ResolvedConnectionConfig}, applying the pool SIZING (`connectionLimit` = `maxPool`) +
 * `enableKeepAlive` / `keepAliveInitialDelay` AT CONSTRUCTION (the config is the sole source of the
 * cap) on top of {@link mysqlConnectionOptions}. Returns the owned-connection adapter + closer (which first gives the current request's connections back, `closeAfterRequestConnections`).
 * A new connection runs the {@link sessionStatements} of `config` (charset, queryTimeout) once, when it is made
 * ({@link takeMysqlConnection}).
 *
 * NB: mysql2 has no `min` idle floor — `minPool` is a no-op there (a documented per-driver deviation;
 * the SIZING CAP that matters — `maxPool` → `connectionLimit` — is honored). `createPool` is the
 * `mysql2/promise` factory (peer dep, passed in).
 */
// @implements CONF-8, CONF-11, CONF-4
export function mysqlPoolFactory(mysql2: { createPool(config: Record<string, unknown>): MysqlOwnedPoolWithEnd }, logger?: Logger): PoolFactory {
  return (config: ResolvedConnectionConfig, _role: 'reader' | 'writer'): { pool: AsyncConnectionPool; close: PoolCloser } => {
    const pool = mysql2.createPool({
      ...mysqlConnectionOptions(config),
      // SIZING (construction knob): connectionLimit = maxPool (the sole source of the cap).
      connectionLimit: config.maxPool,
      connectTimeout: config.connectTimeoutMillis,
      // keepAlive (construction knob).
      enableKeepAlive: config.keepAlive,
      ...(config.keepAlive ? { keepAliveInitialDelay: config.keepAliveInitialDelayMillis } : {}),
    });
    if (config.idleTimeoutMillis > 0) closeWhenIdle(pool, config.idleTimeoutMillis);
    const session = sessionStatements(config);
    const taken: MysqlOwnedPoolLike = { getConnection: () => takeMysqlConnection(pool, session) };
    return { pool: mysqlConnectionPool(taken, config.connectTimeoutMillis, logger), close: () => closeAfterRequestConnections(() => pool.end()) };
  };
}
