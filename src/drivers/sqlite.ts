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
  /** Whether the statement returns rows (SELECT, RETURNING, WITH … SELECT, a reading PRAGMA …) */
  readonly reader: boolean;
  /** Whether the statement writes nothing */
  readonly readonly: boolean;
  /** Reads every integer as a `bigint` */
  safeIntegers(): BetterSqlite3Statement;
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
}

// ============================================
// Parameter Conversion
// ============================================

/**
 * Convert parameters to SQLite-compatible types
 * - boolean -> 0/1
 * - Date -> ISO string
 * - undefined -> null
 * - Buffer and Uint8Array -> as they are, for a BLOB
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
    if (param instanceof Uint8Array) {
      return param;
    }
    // Convert objects and arrays to JSON strings for SQLite storage
    // (SQLite doesn't have native JSON/Array types)
    if (typeof param === 'object') {
      return JSON.stringify(param);
    }
    return param;
  });
}

// ============================================
// Statement Execution
// ============================================

/** Whether a cell is, or may have been rounded from, an integer that a number does not hold. */
function mayBeRounded(row: Record<string, unknown>): boolean {
  for (const name in row) {
    const v = row[name];
    if (typeof v === 'number' && (v > Number.MAX_SAFE_INTEGER || v < Number.MIN_SAFE_INTEGER)) return true;
  }
  return false;
}

/** The rows of a statement. An integer that a number does not hold is its text, as the drivers of the other databases give it. */
function readRows(stmt: BetterSqlite3Statement, params: unknown[]): Record<string, unknown>[] {
  // Reading every integer as a `bigint` is slower, so a statement that only reads is run again where it matters
  if (stmt.readonly) {
    const rows = stmt.all(...params) as Record<string, unknown>[];
    if (!rows.some(mayBeRounded)) return rows;
  }
  const rows = stmt.safeIntegers().all(...params) as Record<string, unknown>[];
  for (const row of rows) {
    for (const name in row) {
      const v = row[name];
      if (typeof v === 'bigint') row[name] = Number.isSafeInteger(Number(v)) ? Number(v) : String(v);
    }
  }
  return rows;
}

/** Run one statement; the statement itself says whether it returns rows. */
function runStatement(db: BetterSqlite3Database, sql: string, params: unknown[]): QueryResult {
  const stmt = db.prepare(sql);
  if (stmt.reader) {
    const rows = readRows(stmt, params);
    return { rows, rowCount: rows.length };
  }
  return { rows: [], rowCount: stmt.run(...params).changes };
}

// ============================================
// SQLite Connection Wrapper
// ============================================

/** The database's one connection, lent to one holder at a time (see SqliteDriver.getConnection). */
class SqliteConnection implements DBConnection {
  constructor(private db: BetterSqlite3Database, private onRelease: () => void) {}

  async query(sql: string, params?: unknown[]): Promise<QueryResult> {
    return runStatement(this.db, sql, convertParams(params || []));
  }

  release(_error?: Error | boolean): void {
    this.onRelease();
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
  private config: DBConfig;
  private logger: Logger;
  /** Settles when the connection is free: the end of the queue of its holders. `null`: nobody holds it. */
  private lent: Promise<void> | null = null;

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
   * Wait for the connection to be released, as long as a pool lets a caller wait for one
   * (`DBConfig.timeout`).
   */
  private async untilReleased(lent: Promise<void>): Promise<void> {
    const seconds = this.config.timeout || 30;
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`SQLite: timeout after ${seconds}s waiting for the transaction open on the database to end`)),
        seconds * 1000
      );
    });
    try {
      await Promise.race([lent, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Execute a query outside a transaction. While a transaction is open the statement waits for its turn:
   * run in between, it would be committed or rolled back with it.
   */
  async execute(sql: string, params: unknown[] = []): Promise<QueryResult> {
    const turn = this.lent && this.db?.inTransaction ? await this.getConnection() : null;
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
   * Lend the connection. SQLite has one, so it goes to one holder at a time, in the order asked:
   * overlapping transactions run one after the other.
   */
  async getConnection(): Promise<DBConnection> {
    const previous = this.lent;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    // The next caller waits for this holder, and for the ones before it
    const lent = previous ? previous.then(() => held) : held;
    this.lent = lent;
    void lent.then(() => { if (this.lent === lent) this.lent = null; });
    try {
      if (previous) await this.untilReleased(previous);
      return new SqliteConnection(this.getDb(), release);
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * Close the database
   */
  async close(): Promise<void> {
    if (this.db) {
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

