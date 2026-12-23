/**
 * litedbmodel - SQLite Driver
 *
 * Database driver implementation for SQLite using better-sqlite3.
 * Note: This is a synchronous driver wrapped with async interface.
 */

import type { DBConfig, DBDriver, DBDriverOptions, DBConnection, QueryResult, Logger } from './types';
import { defaultLogger } from './types';

// better-sqlite3 types (optional dependency)
interface BetterSqlite3Database {
  prepare(sql: string): BetterSqlite3Statement;
  exec(sql: string): void;
  close(): void;
  inTransaction: boolean;
}

interface BetterSqlite3Statement {
  /** Whether the statement returns rows (a SELECT, a RETURNING, a WITH that ends in either, …). */
  readonly reader: boolean;
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  /** better-sqlite3: return integer columns as bigint (exact for i64). Optional (feature-detected). */
  safeIntegers?(toggle?: boolean): BetterSqlite3Statement;
}

/**
 * Read de-box (issue #9): SQLite has no separate BIGINT type — better-sqlite3 returns every integer
 * as a JS `number` by default, so an i64 past 2^53 is ALREADY rounded before the v1 decorator's
 * `materializeCell(_, 'int64')` sees it. Enabling `safeIntegers` on the statement makes EVERY integer
 * column arrive as an exact `bigint`, so a `@column.bigint()` cell materializes to the exact string.
 * But that also turns undecorated / int32 columns into bigints; this pass narrows any STRAY bigint
 * back to a JS `number` when it fits safely, else to an exact decimal string — so a value never
 * leaks out as a raw bigint (not JSON-safe). Decorated columns are re-coerced afterwards by the
 * model's `typeCastFromDB` (int64 bigint→string, int32/number bigint→number), so this pass only ever
 * decides the shape of columns WITHOUT a decorator. Mirrors the v2 SCP `materializeRows` narrowing.
 */
function narrowStrayBigints(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const MIN = BigInt(Number.MIN_SAFE_INTEGER);
  const MAX = BigInt(Number.MAX_SAFE_INTEGER);
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      const v = row[key];
      if (typeof v === 'bigint') {
        row[key] = v >= MIN && v <= MAX ? Number(v) : v.toString();
      }
    }
  }
  return rows;
}

/**
 * Run a prepared SELECT with better-sqlite3 in safe-integer mode (feature-detected), then narrow any
 * stray bigint (see {@link narrowStrayBigints}). Returns exact rows the v1 `materializeCell` de-box
 * can consume without i64 rounding.
 */
function allExactRows(stmt: BetterSqlite3Statement, params: unknown[]): Record<string, unknown>[] {
  if (typeof stmt.safeIntegers === 'function') stmt.safeIntegers(true);
  const rows = stmt.all(...params) as Record<string, unknown>[];
  return narrowStrayBigints(rows);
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
    // (SQLite doesn't have native JSON/Array types)
    if (typeof param === 'object') {
      return JSON.stringify(param);
    }
    return param;
  });
}

/** Run one statement with converted parameters. The prepared statement says whether it returns rows. */
function runStatement(db: BetterSqlite3Database, sql: string, params: unknown[]): QueryResult {
  const stmt = db.prepare(sql);
  if (stmt.reader) {
    const rows = allExactRows(stmt, params);
    return { rows, rowCount: rows.length };
  }
  return { rows: [], rowCount: stmt.run(...params).changes };
}

// ============================================
// SQLite Connection Wrapper
// ============================================

/** The database's one connection, in the hands of one holder until `release` ({@link SqliteDriver.getConnection}). */
class SqliteConnection implements DBConnection {
  /**
   * `logger` is not optional: this wrapper is the path a POOLED connection executes on, and it used to log
   * nothing at all — so enabling debug logging showed the statements that went through
   * {@link SqliteDriver.execute} and silently omitted every one that went through a connection (which is
   * most of them: the lazy-relation reads and the writes). A debug view that shows some of the SQL is worse
   * than none, because it reads as complete.
   */
  constructor(private db: BetterSqlite3Database, private logger: Logger, private giveBack: () => void) {}

  async query(sql: string, params?: unknown[]): Promise<QueryResult> {
    this.logger.debug(`SQL: ${sql}`, params ?? []);
    return runStatement(this.db, sql, convertParams(params || []));
  }

  /** A failure such as that of `INSERT OR ROLLBACK`, or a full disk, undoes the transaction. */
  transactionEnded(): boolean {
    return !this.db.inTransaction;
  }

  release(_error?: Error | boolean): void {
    this.giveBack();
  }
}

// ============================================
// SQLite Driver
// ============================================

/**
 * SQLite database driver
 *
 * Requires better-sqlite3 to be installed:
 * npm install better-sqlite3
 * @internal
 */
export class SqliteDriver implements DBDriver {
  readonly name = 'sqlite';

  private db: BetterSqlite3Database | null = null;
  /** Where this driver is while its database is open. */
  openIn?: Set<SqliteDriver>;
  private config: DBConfig;
  private logger: Logger;
  /** Settles once every caller that took or queued for the connection has given it back; `null` ⇒ free. */
  private queue: Promise<void> | null = null;

  constructor(options: DBDriverOptions) {
    this.config = options.config;
    this.logger = options.logger || defaultLogger;
  }

  /**
   * Get or create database connection
   */
  private getDb(): BetterSqlite3Database {
    if (!this.db) {
      try {
        // Dynamic import to make better-sqlite3 optional
        const Database = require('better-sqlite3');
        this.db = new Database(this.config.database) as BetterSqlite3Database;

        // Enable WAL mode for better concurrent access
        this.db.exec('PRAGMA journal_mode = WAL');
        this.openIn?.add(this);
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

  /**
   * Execute a query outside a transaction. While one is open on the connection the statement queues behind
   * it: run in between, it would be committed or rolled back with it.
   */
  async execute(sql: string, params: unknown[] = []): Promise<QueryResult> {
    const turn = this.queue !== null && this.db?.inTransaction ? await this.getConnection() : undefined;
    const db = this.getDb();
    const convertedParams = convertParams(params);
    this.logger.debug(`SQL: ${sql}`, convertedParams);

    const startTime = Date.now();
    try {
      const result = runStatement(db, sql, convertedParams);

      const duration = Date.now() - startTime;
      this.logger.debug(`Query completed in ${duration}ms, rows: ${result.rowCount}`);
      return result;
    } catch (error) {
      this.logger.error(`Query failed: ${sql}`, error);
      throw error;
    } finally {
      turn?.release();
    }
  }

  /**
   * Execute a write query (same as execute for SQLite)
   */
  async executeWrite(sql: string, params: unknown[] = []): Promise<QueryResult> {
    return this.execute(sql, params);
  }

  /**
   * Take the connection. SQLite has one, so callers get it one at a time in the order they ask (overlapping
   * transactions run one after the other), and wait as long as for a pooled one: `DBConfig.timeout`.
   */
  // @implements FR-312
  async getConnection(): Promise<DBConnection> {
    const ahead = this.queue;
    let settle!: () => void;
    const mine = new Promise<void>((resolve) => { settle = resolve; });
    const queue = ahead === null ? mine : ahead.then(() => mine);
    this.queue = queue;
    // Free only once everyone ahead is done too: a caller that gave up waiting frees nothing
    void queue.then(() => { if (this.queue === queue) this.queue = null; });
    try {
      if (ahead !== null) await this.waitFor(ahead);
      return new SqliteConnection(this.getDb(), this.logger, settle);
    } catch (error) {
      settle();
      throw error;
    }
  }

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

  /**
   * Close the database
   */
  async close(): Promise<void> {
    if (this.db) {
      this.openIn?.delete(this);
      this.db.close();
      this.db = null;
    }
  }

  /**
   * Set logger
   */
  setLogger(logger: Logger): void {
    this.logger = logger;
  }

  /**
   * Get the underlying database (for advanced use)
   */
  getDatabase(): BetterSqlite3Database | null {
    return this.db;
  }
}

/**
 * Create a SQLite driver instance
 */
export function createSqliteDriver(options: DBDriverOptions): SqliteDriver {
  return new SqliteDriver(options);
}

