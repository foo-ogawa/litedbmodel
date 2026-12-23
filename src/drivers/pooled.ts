/**
 * litedbmodel - the pools of a driver
 *
 * What the PostgreSQL and MySQL drivers have in common: one set of connection pools per database config, which every
 * statement of the config runs on, whether it comes from the driver, from `DBModel` or from `getPool()`.
 */

import type { DBConfig, DBDriverOptions } from './types';
import type { AsyncConnectionPool } from '../scp/exec-context';
import { closeEach } from '../scp/connection-routing';
import { isResendableStatement } from '../scp/middleware';
import { isConnectionError } from '../connection-errors';

/** A pool as this module sees it. */
interface Pool {
  end(): Promise<void>;
}

/** The writer's config: what `writerConfig` leaves out is that of the main config. */
// @implements FR-509
function writerConfigOf(config: DBConfig, writerConfig: DBConfig): DBConfig {
  const given = Object.entries(writerConfig).filter(([, value]) => value !== undefined);
  return { ...config, ...Object.fromEntries(given) };
}

/** A read outside a transaction is sent once more after a connection error, when sending it twice cannot write twice. */
export function maySendAgain(error: unknown, sql: string): boolean {
  return error instanceof Error && isConnectionError(error) && isResendableStatement(sql);
}

/** Close every driver of `open`. One that fails does not keep the others open; the first failure is thrown. */
export async function closeDrivers(open: ReadonlySet<{ close(): Promise<void> }>): Promise<void> {
  await closeEach([...open].map((driver) => () => driver.close()));
}

/**
 * The reader and writer pools of one database config. They are opened with the driver, closed by `close()`, and opened
 * again by the next use.
 */
export abstract class PooledDriver<P extends Pool> {
  abstract readonly name: 'postgres' | 'mysql';

  protected readonly config: DBConfig;
  protected readonly writerConfig: DBConfig | null;
  private pool!: P;
  private writerPool: P | null = null;

  /** `open`: the drivers of this kind whose pools are open. */
  constructor(options: DBDriverOptions, private readonly open: Set<PooledDriver<P>>) {
    this.config = options.config;
    this.writerConfig = options.writerConfig ? writerConfigOf(options.config, options.writerConfig) : null;
    this.openPools();
  }

  /** Build the pool of a config. It connects when it is first used. */
  protected abstract createPool(config: DBConfig): P;

  /** The caller has already closed this pool with its own `end()`. */
  protected abstract isEnded(pool: P): boolean;

  /** The pool as the connections of an execution context; `pool` gives the one that is open when a connection is taken. */
  protected abstract connectionsOf(pool: () => P, config: DBConfig): AsyncConnectionPool;

  private openPools(): void {
    this.pool = this.createPool(this.config);
    this.writerPool = this.writerConfig ? this.createPool(this.writerConfig) : null;
    this.open.add(this);
  }

  /**
   * Get the underlying pool: the reader's, when the config has a writer.
   */
  getPool(): P {
    if (!this.open.has(this)) this.openPools();
    return this.pool;
  }

  /**
   * Get the underlying writer pool
   */
  getWriterPool(): P | null {
    if (!this.open.has(this)) this.openPools();
    return this.writerPool;
  }

  /** The pool of writes, of transactions and of reads that must see them. */
  protected writer(): P {
    return this.getWriterPool() ?? this.getPool();
  }

  /** The config `pool` was built from. */
  protected configOf(pool: P): DBConfig {
    return this.writerConfig !== null && pool === this.writerPool ? this.writerConfig : this.config;
  }

  /** The same pools for an execution context. They stay valid after `close()`. */
  connectionPools(): { reader: AsyncConnectionPool; writer: AsyncConnectionPool } {
    const reader = { ...this.connectionsOf(() => this.getPool(), this.config), maySendAgain };
    return { reader, writer: this.writerConfig ? { ...this.connectionsOf(() => this.writer(), this.writerConfig), maySendAgain } : reader };
  }

  /**
   * Close all connections
   */
  async close(): Promise<void> {
    if (!this.open.delete(this)) return;
    const pools = this.writerPool ? [this.pool, this.writerPool] : [this.pool];
    await closeEach(pools.filter((pool) => !this.isEnded(pool)).map((pool) => () => pool.end()));
  }
}
