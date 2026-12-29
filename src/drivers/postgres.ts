/**
 * litedbmodel - PostgreSQL Driver
 *
 * Database driver implementation for PostgreSQL using node-postgres (pg).
 * The pg package is dynamically loaded to make it an optional dependency.
 */

import type { DBConfig, DBDriver, DBDriverOptions, DBConnection, QueryResult, Logger } from './types';
import { defaultLogger } from './types';
import { isConnectionError, isResendableStatement, acquireCheckedConnection, DEFAULT_RETRY_LIMIT } from '../connection-errors';
import { replacePlaceholders } from '../DBValues';
import { bitColumnsRead } from '../TypeCast';
import { closeAfterRequestConnections, currentConnectionTable, currentRequestUsedWriter, type ConnectionTable } from '../RequestScope';
import { scopedQuery, scopedConnection, type ScopedPools } from './scoped';

// pg types (loaded dynamically)
type Pool = import('pg').Pool;
type PoolConfig = import('pg').PoolConfig;
type PoolClient = import('pg').PoolClient;

// ============================================
// Connection Pool Management
// ============================================

const pools: Map<string, Pool> = new Map();
let pgModule: typeof import('pg') | null = null;

/**
 * Load pg module dynamically
 */
function getPgModule(): typeof import('pg') {
  if (!pgModule) {
    try {
      pgModule = require('pg');
    } catch (_err) {
      throw new Error(
        'PostgreSQL driver requires pg package. Install it with: npm install pg'
      );
    }
  }
  return pgModule!;
}

/**
 * The options a pool is opened with, read by both the pool and its cache key.
 */
function poolOptions(config: DBConfig): PoolConfig {
  return {
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    max: config.max || 10,
    connectionTimeoutMillis: (config.timeout || 30) * 1000,
    idleTimeoutMillis: config.idleTimeoutMillis ?? 10000,
    query_timeout: (config.queryTimeout || 30) * 1000,
    // Server-side limit too: query_timeout alone leaves the statement (and its locks) running
    statement_timeout: (config.queryTimeout || 30) * 1000,
    keepAlive: config.keepAlive,
    keepAliveInitialDelayMillis: config.keepAliveInitialDelayMillis,
  };
}

/**
 * Cache key of a pool: all of its options, so that only configurations opening the same pool share one.
 */
function getPoolKey(config: DBConfig): string {
  return JSON.stringify(poolOptions(config));
}

/**
 * Get or create a connection pool
 */
function getPool(config: DBConfig): Pool {
  const key = getPoolKey(config);

  let pool = pools.get(key);
  if (!pool) {
    const { Pool } = getPgModule();
    pool = new Pool(poolOptions(config));
    pool.on('error', (err) => {
      // Prevent unhandled error crash from idle client disconnections
      defaultLogger.warn('Pool idle client error', err);
    });
    pools.set(key, pool);
  }

  return pool;
}

/**
 * Close a specific pool (after the current request gave its connections back)
 */
async function closePool(config: DBConfig): Promise<void> {
  const key = getPoolKey(config);
  const pool = pools.get(key);
  if (pool) {
    await closeAfterRequestConnections(() => pool.end());
    pools.delete(key);
  }
}

/**
 * Close all connection pools (after the current request gave its connections back)
 */
export function closeAllPools(): Promise<void> {
  return closeAfterRequestConnections(async () => {
    for (const pool of pools.values()) {
      await pool.end();
    }
    pools.clear();
    clearQueryCache();
  });
}

/**
 * Convert ?-style placeholders to PostgreSQL-style ($1, $2, ...)
 */
function convertPlaceholders(sql: string): string {
  let index = 0;
  return replacePlaceholders(sql, () => `$${++index}`);
}

// ============================================
// Unified Query Cache
// ============================================

interface CachedQuery {
  convertedSql: string;
  isMulti: boolean;
  /** Prepared statement name; absent until the SQL text is seen a second time. */
  name?: string;
}

/**
 * Upper bounds of the query cache. A prepared statement lives on every pooled connection until the
 * connection closes, so naming every distinct SQL text (e.g. `IN (${ids})` per list length) would grow
 * the client map and the server-side statements without limit. A text is named only when it repeats,
 * and at most {@link MAX_NAMED_STATEMENTS} texts are ever named; a text seen once is kept (unnamed) in a
 * FIFO window of {@link MAX_UNNAMED_QUERIES}.
 */
const MAX_NAMED_STATEMENTS = 1000;
const MAX_UNNAMED_QUERIES = 1000;

let preparedStmtCounter = 0;
const queryCache: Map<string, CachedQuery> = new Map();
const unnamedQueries: Map<string, CachedQuery> = new Map();

/**
 * Resolve a ?-placeholder SQL into its cached converted form, multi-statement flag,
 * and prepared statement name (when the text repeats). On a named hit (the common ORM path),
 * this is a single Map lookup — no regex, no string allocation.
 */
function resolveQuery(sql: string): CachedQuery {
  let cached = queryCache.get(sql);
  if (cached) return cached;
  cached = unnamedQueries.get(sql);
  if (cached) {
    if (preparedStmtCounter < MAX_NAMED_STATEMENTS) {
      unnamedQueries.delete(sql);
      cached.name = `ldb_${++preparedStmtCounter}`;
      queryCache.set(sql, cached);
    }
    return cached;
  }
  const convertedSql = convertPlaceholders(sql);
  // Multi-statement detection without intermediate allocations
  let isMulti = false;
  let end = convertedSql.length - 1;
  while (end >= 0 && (convertedSql[end] === ' ' || convertedSql[end] === '\n' || convertedSql[end] === '\t' || convertedSql[end] === '\r')) end--;
  if (end >= 0 && convertedSql[end] === ';') end--;
  for (let i = 0; i <= end; i++) {
    if (convertedSql[i] === ';') { isMulti = true; break; }
  }
  cached = { convertedSql, isMulti };
  if (unnamedQueries.size >= MAX_UNNAMED_QUERIES) {
    unnamedQueries.delete(unnamedQueries.keys().next().value as string);
  }
  unnamedQueries.set(sql, cached);
  return cached;
}

/**
 * Clear query cache (called when pools are closed)
 */
function clearQueryCache(): void {
  queryCache.clear();
  unnamedQueries.clear();
  preparedStmtCounter = 0;
}

// ============================================
// Results
// ============================================

/** The type of a `BIT(n)` column (`pg_type.oid`). */
const BIT_OID = 1560;

function queryResult(result: import('pg').QueryResult): QueryResult {
  const rows = result.rows as Record<string, unknown>[];
  // Several statements in one text have no `fields` of their own
  if (result.fields?.some((f) => f.dataTypeID === BIT_OID)) {
    bitColumnsRead(rows, result.fields.filter((f) => f.dataTypeID === BIT_OID).map((f) => f.name));
  }
  return { rows, rowCount: result.rowCount ?? 0 };
}

// ============================================
// PostgreSQL Connection Wrapper
// ============================================

class PostgresConnection implements DBConnection {
  /** Error emitted by the client while it was leased (pg-pool detaches its idle listener until release) */
  private clientError: Error | undefined;

  private readonly onClientError = (err: Error): void => {
    // Prevent unhandled error crash from a disconnection while the client is leased
    this.clientError ??= err;
    defaultLogger.warn('Leased client error', err);
  };

  constructor(private client: PoolClient) {
    this.client.on('error', this.onClientError);
  }

  async query(sql: string, params?: unknown[]): Promise<QueryResult> {
    const q = resolveQuery(sql);
    const result = q.isMulti
      ? await this.client.query(q.convertedSql, params)
      : await this.client.query({ name: q.name, text: q.convertedSql, values: params });
    return queryResult(result);
  }

  release(error?: Error | boolean): void {
    this.client.removeListener('error', this.onClientError);
    this.client.release(error ?? this.clientError);
  }
}

// ============================================
// PostgreSQL Driver
// ============================================

/**
 * PostgreSQL database driver
 * @internal
 */
export class PostgresDriver implements DBDriver {
  readonly name = 'postgres';

  private pool: Pool;
  private writerPool: Pool | null;
  private config: DBConfig;
  private writerConfig: DBConfig | null;
  private logger: Logger;
  /** The pools as a request that holds its connections takes them ({@link scopedQuery}). */
  private readonly scoped: ScopedPools<Pool>;

  constructor(options: DBDriverOptions) {
    this.config = options.config;
    this.writerConfig = options.writerConfig || null;
    this.pool = getPool(options.config);
    this.writerPool = options.writerConfig ? getPool(options.writerConfig) : null;
    this.logger = options.logger || defaultLogger;
    const readerWait = poolOptions(this.config).connectionTimeoutMillis;
    const writerWait = this.writerConfig ? poolOptions(this.writerConfig).connectionTimeoutMillis : readerWait;
    this.scoped = {
      reader: () => this.pool,
      writer: () => this.writerPool || this.pool,
      getConnection: (checkAttempts) => this.getConnection(checkAttempts),
      source: (pool, checkAttempts) => ({
        open: () => this.connect(pool, checkAttempts),
        close: (conn, destroy) => conn.release(destroy || undefined),
        waitMillis: pool === this.pool ? readerWait : writerWait,
      }),
    };
  }

  /**
   * Execute a read query (`onWriter`: on the writer pool, for a read routed to the writer). After a
   * connection error the statement is re-sent once only when `isResendableStatement` allows it
   * (read-only and calls no function), on a connection that passed the probe of {@link connect} (at most
   * `DEFAULT_RETRY_LIMIT` connections are tried); anything else is thrown. Inside a request that holds its
   * connections it runs on the request's connection; a request that used the writer reads from the writer.
   */
  async execute(sql: string, params: unknown[] = [], onWriter = false): Promise<QueryResult> {
    const table = currentConnectionTable();
    if (table !== undefined) return scopedQuery(table, this.scoped, onWriter, sql, params, isResendableStatement(sql), this.logger);
    const pool = onWriter || currentRequestUsedWriter(this.pool) ? this.writerPool || this.pool : this.pool;
    const q = resolveQuery(sql);
    this.logger.debug(`SQL: ${q.convertedSql}`, params);

    const startTime = Date.now();
    try {
      const result = q.isMulti
        ? await pool.query(q.convertedSql, params)
        : await pool.query({ name: q.name, text: q.convertedSql, values: params });
      const duration = Date.now() - startTime;
      this.logger.debug(`Query completed in ${duration}ms, rows: ${result.rowCount}`);
      return queryResult(result);
    } catch (error) {
      if (isConnectionError(error as Error) && isResendableStatement(sql)) {
        this.logger.warn(`Connection error, retrying query: ${q.convertedSql}`);
        let conn: PostgresConnection | undefined;
        try {
          conn = await this.connect(pool, DEFAULT_RETRY_LIMIT);
          const result = await conn.query(sql, params);
          conn.release();
          this.logger.debug(`Retry succeeded in ${Date.now() - startTime}ms, rows: ${result.rowCount}`);
          return result;
        } catch (retryError) {
          conn?.release(retryError as Error);
          this.logger.error(`Retry also failed: ${q.convertedSql}`, retryError);
          throw retryError;
        }
      }
      this.logger.error(`Query failed: ${q.convertedSql}`, error);
      throw error;
    }
  }

  /**
   * Execute a write query (uses writer pool if available)
   */
  async executeWrite(sql: string, params: unknown[] = []): Promise<QueryResult> {
    const table = currentConnectionTable();
    if (table !== undefined) return scopedQuery(table, this.scoped, true, sql, params, false, this.logger);
    const conn = this.writerPool || this.pool;
    const q = resolveQuery(sql);
    this.logger.debug(`SQL: ${q.convertedSql}`, params);

    const startTime = Date.now();
    try {
      const result = q.isMulti
        ? await conn.query(q.convertedSql, params)
        : await conn.query({ name: q.name, text: q.convertedSql, values: params });
      const duration = Date.now() - startTime;
      this.logger.debug(`Write completed in ${duration}ms, rows: ${result.rowCount}`);
      return queryResult(result);
    } catch (error) {
      this.logger.error(`Write failed: ${q.convertedSql}`, error);
      throw error;
    }
  }

  /**
   * Get a connection for transaction (uses writer pool if available)
   */
  async getConnection(checkAttempts?: number): Promise<DBConnection> {
    // Transactions always use writer pool for consistency
    return this.connect(this.writerPool || this.pool, checkAttempts);
  }

  /**
   * The connection a transaction runs on inside a request that holds its connections: the request's
   * connection of the writer pool (the reader pool when there is none), held until release.
   */
  requestConnection(table: ConnectionTable, checkAttempts?: number): Promise<DBConnection> {
    return scopedConnection(table, this.scoped, checkAttempts);
  }

  /**
   * Acquire a connection from `pool` — the one acquisition point of the transaction and of the re-send
   * after a connection error. With `checkAttempts` (a retry after a connection error) each connection is
   * probed and a dead one destroyed and replaced, at most that many ({@link acquireCheckedConnection}).
   */
  private async connect(pool: Pool, checkAttempts?: number): Promise<PostgresConnection> {
    const take = async (): Promise<PostgresConnection> => new PostgresConnection(await pool.connect());
    if (checkAttempts === undefined) return take();
    return acquireCheckedConnection(take, (conn, probe) => conn.query(probe), (conn) => conn.release(true), checkAttempts);
  }

  /**
   * Close all connections
   */
  async close(): Promise<void> {
    await closePool(this.config);
    if (this.writerConfig) {
      await closePool(this.writerConfig);
    }
  }

  /**
   * Set logger
   */
  setLogger(logger: Logger): void {
    this.logger = logger;
  }

  /**
   * Get the underlying pool (for backward compatibility)
   */
  getPool(): Pool {
    return this.pool;
  }

  /**
   * Get the underlying writer pool
   */
  getWriterPool(): Pool | null {
    return this.writerPool;
  }
}

/**
 * Create a PostgreSQL driver instance
 */
export function createPostgresDriver(options: DBDriverOptions): PostgresDriver {
  return new PostgresDriver(options);
}
