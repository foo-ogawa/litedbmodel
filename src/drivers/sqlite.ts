/**
 * litedbmodel - SQLite Driver
 *
 * Database driver implementation for SQLite using better-sqlite3.
 * Note: This is a synchronous driver wrapped with async interface.
 */

import type { DBConfig, DBDriver, DBDriverOptions, DBConnection, QueryResult, Logger } from './types';
import { defaultLogger } from './types';
import { requestConnectionTable, type ConnectionTable } from '../RequestScope';
import { statementOn } from './sqlite-statement';
import { closeEach, writerConfigOf } from '../scp/connection-routing';

// better-sqlite3 types (optional dependency)
// @implements CONF-9
interface BetterSqlite3Database {
  prepare(sql: string): BetterSqlite3Statement;
  exec(sql: string): void;
  close(): void;
  inTransaction: boolean;
}

// @implements CONF-9, COL-3
interface BetterSqlite3Statement {
  /** Whether the statement returns rows (a SELECT, a RETURNING, a WITH that ends in either, …). */
  readonly reader: boolean;
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  /** better-sqlite3: return integer columns as bigint (exact for i64). Optional (feature-detected). */
  safeIntegers?(toggle: boolean): BetterSqlite3Statement;
}

// @implements COL-3
const MIN = BigInt(Number.MIN_SAFE_INTEGER);
// @implements COL-3
const MAX = BigInt(Number.MAX_SAFE_INTEGER);

/** An integer of a column whose type is not declared: a `number` when one holds it exactly, else its digits. A `bigint` has no form in JSON. */
// @implements COL-3
export function undeclaredInteger(v: bigint): number | string {
  return v >= MIN && v <= MAX ? Number(v) : v.toString();
}

/**
 * The rows of a statement, every integer exact. SQLite has no separate BIGINT type: better-sqlite3 returns an integer as a
 * JS `number`, which rounds one past 2^53, or with `safeIntegers` every integer as a `bigint`. `stmt` gives them the second
 * way, and each is given as {@link undeclaredInteger}, which a column of a model is then read from as its declared type.
 * With `exact`, each stays a `bigint`.
 */
// @implements COL-3
function allExactRows(stmt: BetterSqlite3Statement, params: unknown[], exact: boolean): Record<string, unknown>[] {
  const rows = stmt.all(...params) as Record<string, unknown>[];
  if (exact) return rows;
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      const v = row[key];
      if (typeof v === 'bigint') row[key] = undeclaredInteger(v);
    }
  }
  return rows;
}

// ============================================
// Parameter Conversion
// ============================================

/**
 * Convert parameters to SQLite-compatible types
 * - boolean -> 0/1
 * - Date -> ISO string
 * - undefined -> null
 */
// @implements COL-8, GEN-4-1
function convertParams(params: unknown[]): unknown[] {
  return params.map((param) => {
    if (param === undefined) {
      return null;
    }
    if (param === null) {
      return null;
    }
    if (typeof param === 'boolean') {
      return param ? 1 : 0;
    }
    if (param instanceof Date) {
      return param.toISOString();
    }
    // Convert objects and arrays to JSON strings for SQLite storage
    // (SQLite doesn't have native JSON/Array types); a byte string is a BLOB.
    if (typeof param === 'object' && !(param instanceof Uint8Array)) {
      return JSON.stringify(param);
    }
    return param;
  });
}

/** Run one statement, in a transaction or outside one, and tell `logger` of it and of its failure. The prepared statement says whether it returns rows. */
// @implements CONF-3, CONF-9, RAW-2
function runStatement(db: BetterSqlite3Database, logger: Logger, sql: string, params: unknown[], exact: boolean): QueryResult {
  const values = convertParams(params);
  logger.debug(`SQL: ${sql}`, values);
  try {
    const stmt = statementOn(db, sql, true);
    if (stmt.reader) {
      const rows = allExactRows(stmt, values, exact);
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: stmt.run(...values).changes };
  } catch (error) {
    logger.error(`Query failed: ${sql}`, error);
    throw error;
  }
}

// ============================================
// SQLite Connection Wrapper
// ============================================

/** The database's one connection, in the hands of one holder until `release` ({@link SqliteDriver.getConnection}). */
// @implements TX-12
class SqliteConnection implements DBConnection {
  /**
   * `logger` is not optional: this wrapper is the path a POOLED connection executes on, and it used to log
   * nothing at all — so enabling debug logging showed the statements that went through
   * {@link SqliteDriver.execute} and silently omitted every one that went through a connection (which is
   * most of them: the lazy-relation reads and the writes). A debug view that shows some of the SQL is worse
   * than none, because it reads as complete.
   */
  // @implements TX-12, CONF-3
  constructor(private db: BetterSqlite3Database, private logger: Logger, private giveBack: () => void) {}

  // @implements CONF-3
  async query(sql: string, params?: unknown[], _keys?: undefined, exact = false): Promise<QueryResult> {
    return runStatement(this.db, this.logger, sql, params ?? [], exact);
  }

  /** A failure such as that of `INSERT OR ROLLBACK`, or a full disk, undoes the transaction. */
  // @implements TX-13
  transactionEnded(): boolean {
    return !this.db.inTransaction;
  }

  // @implements TX-12
  release(_error?: Error | boolean): void {
    this.giveBack();
  }
}

// ============================================
// SQLite Driver
// ============================================

/**
 * The database files whose connection is open, whichever handler opened them: the ones
 * {@link closeAllSqlitePools} closes.
 */
// @implements CONF-4
const openFiles = new Set<SqliteFile>();

/**
 * Close every open SQLite connection: the ones of the global handler and of every other handler (such as that of
 * `createDBBase`). One that fails does not keep the others open. @internal
 */
// @implements CONF-4, CONF-4-01
export function closeAllSqlitePools(): Promise<void> {
  return closeEach([...openFiles].map((file) => async () => file.close()));
}

/** One database file: its one connection, and the callers that hold or wait for it. */
// @implements TX-12
class SqliteFile {
  private db: BetterSqlite3Database | null = null;
  /** Settles once every caller that took or queued for the connection has given it back; `null` ⇒ free. */
  private queue: Promise<void> | null = null;
  /** The milliseconds after which an unused connection is closed, when `idleTimeoutMillis` is written; 0: never. */
  private readonly idle: number;
  /** The requests that use the connection. */
  private users = 0;
  private timer: NodeJS.Timeout | undefined;

  // @implements TX-12, CONF-11
  constructor(private readonly config: DBConfig) {
    // A database in memory is in its connection, and so is a temporary one (`''`): they are never closed for being idle.
    const inConnection = config.database === ':memory:' || config.database === '';
    // A delay past 2^31 - 1 ms is 1 ms to `setTimeout`.
    this.idle = inConnection ? 0 : Math.min(config.idleTimeoutMillis ?? 0, 2_147_483_647);
  }

  /** Keep the connection while the request of `table` uses it. */
  // @implements CONF-11
  use(table: ConnectionTable): void {
    if (this.idle === 0) return;
    clearTimeout(this.timer);
    if (table.atClose(this, () => { this.users--; this.rest(); })) this.users++;
  }

  /** Close the connection after the idle time, unless a request or a transaction takes it before. */
  // @implements CONF-11
  rest(): void {
    if (this.idle === 0 || this.users > 0 || this.queue !== null) return;
    clearTimeout(this.timer);
    // A transaction begun by hand stays open: closing would roll it back.
    this.timer = setTimeout(() => { if (!this.db?.inTransaction) this.close(); }, this.idle).unref();
  }

  /**
   * Get or create database connection
   */
  // @implements CONF-9
  getDb(): BetterSqlite3Database {
    if (!this.db) {
      try {
        // Dynamic import to make better-sqlite3 optional
        const Database = require('better-sqlite3');
        this.db = new Database(this.config.database) as BetterSqlite3Database;
        openFiles.add(this);

        // Enable WAL mode for better concurrent access
        this.db.exec('PRAGMA journal_mode = WAL');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') {
          throw new Error(
            'SQLite driver requires better-sqlite3 package. Install it with: npm install better-sqlite3'
          );
        }
        throw err;
      }
    }
    return this.db;
  }

  /** Is a transaction open on the connection, which a statement outside it must wait for? */
  // @implements TX-12
  get busy(): boolean {
    return this.queue !== null && this.db?.inTransaction === true;
  }

  /**
   * Take the connection. A file has one, so callers get it one at a time in the order they ask (overlapping
   * transactions run one after the other), and wait as long as for a pooled one: `DBConfig.timeout`.
   */
  // @implements TX-12
  async take(logger: Logger): Promise<DBConnection> {
    const ahead = this.queue;
    let settle!: () => void;
    const mine = new Promise<void>((resolve) => { settle = resolve; });
    const queue = ahead === null ? mine : ahead.then(() => mine);
    this.queue = queue;
    // Free only once everyone ahead is done too: a caller that gave up waiting frees nothing
    void queue.then(() => {
      if (this.queue !== queue) return;
      this.queue = null;
      this.rest();
    });
    try {
      if (ahead !== null) await this.waitFor(ahead);
      return new SqliteConnection(this.getDb(), logger, settle);
    } catch (error) {
      settle();
      throw error;
    }
  }

  // @implements TX-12
  private async waitFor(ahead: Promise<void>): Promise<void> {
    const seconds = this.config.timeout || 30;
    let timer: NodeJS.Timeout | undefined;
    const tooLong = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`SQLite: timeout after ${seconds}s waiting for the connection held by another transaction`)),
        seconds * 1000
      );
    });
    try {
      await Promise.race([ahead, tooLong]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The connection, when it is open. */
  // @implements TX-12
  get database(): BetterSqlite3Database | null {
    return this.db;
  }

  // @implements TX-12
  close(): void {
    clearTimeout(this.timer);
    if (this.db) {
      this.db.close();
      this.db = null;
      openFiles.delete(this);
    }
  }
}

/**
 * SQLite database driver
 *
 * Requires better-sqlite3 to be installed:
 * npm install better-sqlite3
 *
 * With `writerConfig`, its file is the writer: a transaction and a write run on it, a read on the file of `config`,
 * and the request that used the writer reads the writer too (the request's routing, as for PostgreSQL and MySQL).
 * @internal
 */
// @implements CONF-9
export class SqliteDriver implements DBDriver {
  readonly name = 'sqlite';

  private readonly reader: SqliteFile;
  private readonly writer: SqliteFile;
  private logger: Logger;

  // @implements CONF-9, TX-12
  constructor(options: DBDriverOptions) {
    this.reader = new SqliteFile(options.config);
    this.writer = options.writerConfig ? new SqliteFile(writerConfigOf(options.config, options.writerConfig)) : this.reader;
    this.logger = options.logger || defaultLogger;
  }

  /** The file of a statement: the writer for `toWriter`, and after the request used the writer. */
  // @implements CONF-9
  private fileFor(toWriter: boolean): SqliteFile {
    // SQL runs only inside a request scope (an SqlOutsideScopeError outside one)
    const table = requestConnectionTable();
    const file = table.route(this, this.reader, this.writer, toWriter);
    file.use(table);
    return file;
  }

  /**
   * Execute a query outside a transaction, on the writer with `onWriter`. While a transaction is open on the
   * connection the statement queues behind it: run in between, it would be committed or rolled back with it.
   */
  // @implements TX-12, REQ-1
  async execute(sql: string, params: unknown[] = [], onWriter = false, exact = false): Promise<QueryResult> {
    const file = this.fileFor(onWriter);
    const turn = file.busy ? await file.take(this.logger) : undefined;
    const db = file.getDb();
    const startTime = Date.now();
    try {
      const result = runStatement(db, this.logger, sql, params, exact);

      const duration = Date.now() - startTime;
      this.logger.debug(`Query completed in ${duration}ms, rows: ${result.rowCount}`);
      return result;
    } finally {
      turn?.release();
      file.rest();
    }
  }

  /**
   * Execute a write query, on the writer
   */
  // @implements CONF-9
  executeWrite(sql: string, params: unknown[] = [], _keys?: undefined, exact = false): Promise<QueryResult> {
    return this.execute(sql, params, true, exact);
  }

  /**
   * Take the writer's connection, for a transaction ({@link SqliteFile.take}).
   */
  // @implements TX-12, REQ-1
  async getConnection(): Promise<DBConnection> {
    return this.fileFor(true).take(this.logger);
  }

  /**
   * Close the database
   */
  // @implements CONF-4
  async close(): Promise<void> {
    this.reader.close();
    this.writer.close();
  }

  /**
   * Set logger
   */
  // @implements CONF-3
  setLogger(logger: Logger): void {
    this.logger = logger;
  }

  /**
   * Get the underlying database (for advanced use)
   */
  // @implements CONF-14
  getDatabase(): BetterSqlite3Database | null {
    return this.reader.database;
  }
}

/**
 * Create a SQLite driver instance
 */
// @implements CONF-9
export function createSqliteDriver(options: DBDriverOptions): SqliteDriver {
  return new SqliteDriver(options);
}

