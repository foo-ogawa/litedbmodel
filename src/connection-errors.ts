import { TransactionClosedError, TransactionRolledBackError, WriteOutsideTransactionError } from './types';
import { isReadOnlyStatement } from './scp/raw';
import { dbErrorCode, failureOfCode } from './scp/errors';

/**
 * The error a statement failed with: a generated method raises `OP_FAILED` with that error as its `cause`,
 * everything else raises the error itself.
 */
// @implements TX-8, TX-14
export function statementError(error: Error): Error {
  return (error as NodeJS.ErrnoException).code === 'OP_FAILED' && error.cause instanceof Error ? error.cause : error;
}

/**
 * Check if an error indicates a broken/stale connection.
 * The retries of a transaction and of a read use it too. A failure the database
 * gave a number ({@link dbErrorCode}) is decided by the number; the message only for one without.
 */
// @implements TX-1, TX-8, TX-8-1, TX-14
export function isConnectionError(error: Error): boolean {
  const failed = statementError(error);
  const number = dbErrorCode(failed);
  if (number !== undefined) return failureOfCode(number) === 'connection';
  const message = failed.message || '';
  const code = (failed as NodeJS.ErrnoException).code || '';

  return (
    message.includes('Connection terminated unexpectedly') ||
    message.includes('Connection terminated') ||
    message.includes('Client has encountered a connection error') ||
    message.includes('read ECONNRESET') ||
    message.includes('connect ECONNREFUSED') ||
    message.includes('Connection lost') ||
    message.includes('This socket has been ended by the other party') ||
    // mysql2's answer for a statement given to a connection that is closed; it carries no code.
    message.includes("Can't add new command when connection is in closed state") ||
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'EPIPE' ||
    code === 'EAI_AGAIN' ||
    code === 'PROTOCOL_CONNECTION_LOST'
  );
}

/**
 * Acquire the connection a retry after a connection error runs on. After a failover or a database restart the
 * pool may still hold dead connections, so each acquired connection is first sent a harmless `SELECT 1`; one
 * that fails it is destroyed (never returned to the pool) and another is acquired, at most `attempts`
 * connections in all (the retry limit). The last probe's error is thrown when every one failed. The probe
 * only shows that the connection is usable — not whether the statement that failed ran on the server.
 * The v1 drivers' re-send and transaction retry, and the SCP transaction retry, all acquire through this.
 */
// @implements TX-11
export async function acquireCheckedConnection<C>(
  acquire: () => Promise<C>,
  query: (conn: C, sql: string) => Promise<unknown>,
  destroy: (conn: C) => void | Promise<void>,
  attempts: number,
): Promise<C> {
  for (let attempt = 1; ; attempt++) {
    const conn = await acquire();
    try {
      await query(conn, 'SELECT 1');
      return conn;
    } catch (error) {
      await destroy(conn);
      if (attempt >= attempts) throw error;
    }
  }
}

/**
 * Wait for `pending` (a wait for a connection) at most `millis`. Past it, the wait is an Error of the
 * same kind as pg-pool's (`timeout exceeded when trying to get a connection (N ms)`), and a value that
 * arrives later is passed to `late` (a connection is given back to its pool). `undefined` or `0` ⇒ no
 * bound. The mysql2 pool adapter of the SCP route, the v1 MySQL driver and the request's connection table all wait
 * through this.
 */
// @implements CONF-8
export function waitForConnection<T>(pending: Promise<T>, millis: number | undefined, late?: (value: T) => void): Promise<T> {
  if (millis === undefined || millis <= 0) return pending;
  return new Promise<T>((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`timeout exceeded when trying to get a connection (${millis} ms)`));
    }, millis);
    pending.then(
      (value) => {
        if (timedOut) late?.(value);
        else {
          clearTimeout(timer);
          resolve(value);
        }
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Is `error` a connection error that a transaction must throw instead of re-running its body? True at the
 * COMMIT stage (the server may have committed before the response was lost: re-running could write twice)
 * and on a connection the caller gave (`TransactionOptions.connection`: a new connection cannot be taken).
 * v1 `DBModel.transaction` and scp `withTransactionAsync` both decide with this.
 */
// @implements TX-1, TX-7
export function isUnretriedConnectionError(
  error: unknown,
  where: { committing: boolean; givenConnection: boolean },
  isConn: (e: Error) => boolean = isConnectionError,
): boolean {
  return (where.committing || where.givenConnection) && error instanceof Error && isConn(error);
}

/**
 * A nested transaction that is given a connection (`TransactionOptions.connection`) must be given the
 * enclosing transaction's own connection (it then joins it); any other connection is an error, never
 * silently ignored. `opened` is the connection the enclosing transaction was opened on. v1
 * `DBModel.transaction` and scp `withTransactionAsync` both decide with this.
 */
// @implements TX-7-1
export function assertNestedConnection<C>(given: C | undefined, opened: C | undefined): void {
  if (given !== undefined && given !== opened) {
    throw new Error('transaction(): the connection option is a different connection from the enclosing transaction\'s');
  }
}

/** The pg `Client` surface {@link LeasedClientGuard} needs (an EventEmitter). */
// @implements TX-5
export interface LeasedClientLike {
  on(event: 'error', listener: (err: Error) => void): unknown;
  removeListener(event: 'error', listener: (err: Error) => void): unknown;
}

/**
 * Receive the 'error' of a pg Client while it is leased. pg-pool detaches its idle listener on checkout,
 * so a disconnection of a leased client would otherwise be an unhandled 'error' that crashes the process.
 * The error is logged. One guard serves every lease of its client: {@link lease} at checkout, {@link settle}
 * on release. An error seen in one lease is not carried into the next.
 */
// @implements TX-5
export class LeasedClientGuard {
  private leaseError: Error | undefined;
  private readonly onError = (err: Error): void => {
    this.leaseError ??= err;
    this.logger.warn('Leased client error', err);
  };

  // @implements TX-5
  constructor(
    private readonly client: LeasedClientLike,
    private readonly logger: { warn(message: string, ...args: unknown[]): void },
  ) {}

  /** Start a lease: receive the client's 'error' until {@link settle}. */
  // @implements TX-5
  lease(): void {
    this.client.on('error', this.onError);
  }

  /**
   * End the lease: detach the listener and return the value for `client.release()` (`destroy`, else the
   * error seen while leased, so that connection is dropped).
   */
  // @implements TX-5
  settle(destroy?: Error | boolean): Error | boolean | undefined {
    this.client.removeListener('error', this.onError);
    const error = this.leaseError;
    this.leaseError = undefined;
    return destroy || error;
  }
}

/** What a transaction asks its connection. */
// @implements TX-13
export interface TransactionConnection {
  /**
   * After a statement of a transaction failed with `error`: has the database undone the whole transaction, so that the
   * next statement would run outside it? A connection without this is never asked (PostgreSQL refuses such statements).
   */
  transactionEnded?(error: unknown): boolean | Promise<boolean>;
  /** The database commits before some statements by itself (MySQL). */
  readonly commitsFirst?: boolean;
  /** Is a transaction open on it, by what the server last said? `undefined`: the driver does not keep that. */
  inTransaction?(): boolean | undefined;
  /** The connection the request keeps, when this one stands for it. @internal */
  readonly kept?: unknown;
}

/**
 * Check the answer to the COMMIT of a transaction in which `failure` was the last failure of a statement. PostgreSQL
 * answers `ROLLBACK` when it undid the transaction. An answer without a `command` is taken as a COMMIT.
 */
// @implements TX-13
export function assertCommitted(answer: { readonly command?: string } | undefined, failure: unknown): void {
  if (answer?.command === 'ROLLBACK') throw new TransactionRolledBackError(failure, true);
}

/** Is `written` a COMMIT? */
// @implements TX-13
export function isCommit(written: string): boolean {
  return CONTROL.exec(bare(written))?.[1] !== undefined;
}

/** The failure of a transaction whose `sql` an `execute` hook answered in the place of the database. */
// @implements MW-1-1
export function notPassedOn(sql: string): Error {
  return new Error(`${sql === 'COMMIT' ? 'The transaction was rolled back, and nothing was saved' : 'The transaction did not begin'}: the execute hook of a middleware did not pass '${sql}' on to the database.`);
}

/** The statements of transaction control an application may write by hand. */
const CONTROL = /^\s*(?:(commit|end)|(rollback|abort)|begin|start\s+transaction)\b(?![^]*\bto\b)/i;
/** `sql` with a space for each comment: what is asked of it is its first words. */
// @implements TX-1
const bare = (sql: string): string => sql.replace(/--.*|#.*|\/\*[^]*?\*\//g, ' ');
/** `COMMIT AND CHAIN` begins the next transaction. */
const CHAINS = /\band\s+chain\b/i;
/** The statements before which MySQL commits by itself. */
const COMMITS_FIRST = /^\s*(?:create|alter|drop|truncate|rename|grant|revoke|lock|begin|start|analyze|optimize|repair|check|flush|reset|cache|install|uninstall)\b(?!\s+temporary\b)/i;

/** The first word of a statement that neither begins nor ends a transaction, and is not looked at further. */
const PLAIN = /^\s*(?:select|insert|update|delete|with)\b/i;

/** The connections on which the application has a transaction open that it began itself. */
// @implements TX-10-3
const begunByHand = new WeakSet<object>();

/** Is a transaction open on the client of `pg`, by the server's last answer? An older `pg` does not keep it. */
// @implements TX-10-3
export function pgInTransaction(client: { getTransactionStatus?(): string | null }): boolean | undefined {
  const status = client.getTransactionStatus?.();
  return status == null ? undefined : status !== 'I';
}

/** Has the application a transaction open on `conn` that it began itself? Asked outside a `transaction()`. */
// @implements TX-10-3
export function hasBegun(conn: TransactionConnection): boolean {
  return conn.inTransaction?.() ?? begunByHand.has(conn);
}

/** `written` ran on `conn` outside a `transaction()`: did it begin a transaction, or end one? */
// @implements TX-10-3
export function ranByHand(conn: TransactionConnection, written: string): void {
  if (PLAIN.test(written)) return;
  const sql = bare(written);
  const control = CONTROL.exec(sql);
  if (control !== null) {
    if ((control[1] ?? control[2]) === undefined || (begunByHand.has(conn) && CHAINS.test(sql))) begunByHand.add(conn);
    else begunByHand.delete(conn);
  } else if (conn.commitsFirst === true && COMMITS_FIRST.test(sql)) begunByHand.delete(conn);
}

/** `written` failed on `conn` with `error`, outside a `transaction()`: did that end the transaction of the application? */
// @implements TX-10-3
export async function failedByHand(conn: TransactionConnection, written: string, error: unknown): Promise<void> {
  if (!begunByHand.has(conn)) return;
  if (conn.commitsFirst === true && COMMITS_FIRST.test(bare(written))) begunByHand.delete(conn);
  else if (await Promise.resolve(conn.transactionEnded?.(error)).catch(() => false)) begunByHand.delete(conn);
}

/**
 * Refuse a `transaction()` on `conn` when the application has a transaction open there: nothing is sent, and that one stays. SQLite
 * refuses the BEGIN itself, and keeps it too.
 */
// @implements TX-10-3
export function assertNoneBegun(conn: TransactionConnection): void {
  if (hasBegun((conn.kept as TransactionConnection | undefined) ?? conn)) throw new Error('transaction(): the connection has a transaction open that transaction() did not start');
}

/** Runs one statement on the connection of a transaction. */
type Send<A> = (sql: string, params?: readonly unknown[]) => Promise<A>;

/**
 * The statements that begin and end a transaction (v1 `DBModel.transaction` and scp `withTransactionAsync` both use it).
 * They pass the `execute` hooks of the middlewares, and what counts is the answer of the connection, not that of a hook: a
 * transaction whose BEGIN did not reach it does not begin, and one whose COMMIT did not is rolled back.
 */
// @implements MW-1-1, TX-4
export class TransactionControl<A extends { readonly command?: string } | undefined> {
  /** The BEGIN ran. */
  begun = false;
  /** The transaction is open on the connection: neither a COMMIT nor a ROLLBACK ran since its BEGIN. */
  open = false;
  /** The COMMIT ran: what fails after it is thrown, and the function is not run again. */
  committed = false;
  /** The function ended the transaction with a COMMIT or a ROLLBACK of its own. */
  endedByOwn = false;
  /** PostgreSQL answered a COMMIT of the function with a ROLLBACK ({@link assertCommitted}). */
  private lost = false;
  /** Did a hook pass the last statement on? */
  private sent = false;
  /** No hook passed the COMMIT on. */
  private withheld = false;

  /** @param mysql The database commits before some statements by itself. */
  // @implements MW-1-1
  constructor(private readonly send: Send<A>, private readonly hooks: () => ((sql: string, send: Send<A>) => Promise<unknown>) | undefined, private readonly mysql: () => boolean) {}

  /**
   * The function ran `written` in the transaction: does it end it, begin another one, or save what was written before? MySQL
   * saves that before it runs some statements, so also of one that `failed`. `answer` is that of the connection.
   */
  // @implements TX-1, TX-9, TX-13, TX-10-4
  ran(written: string, failed = false, answer?: unknown): void {
    const sql = bare(written);
    const control = CONTROL.exec(sql);
    if (control !== null && !failed) {
      const [, commits, undoes] = control;
      this.open = (commits ?? undoes) === undefined || CHAINS.test(sql);
      this.endedByOwn = !this.open;
      if (commits !== undefined) {
        if ((answer as { command?: string } | undefined)?.command === 'ROLLBACK') this.lost = true;
        else this.committed = true;
      }
    }
    if (COMMITS_FIRST.test(sql) && this.mysql()) this.committed = true;
  }

  /** After the function ended the transaction itself, a statement runs outside one: a write is refused, as it is there. */
  // @implements TX-9, TX-10-4
  refusal(written: string): Error | undefined {
    if (!this.endedByOwn) return undefined;
    const sql = bare(written);
    if (isReadOnlyStatement(sql) || CONTROL.test(sql)) return undefined;
    return new WriteOutsideTransactionError(/\w*/.exec(sql.trimStart())![0].toUpperCase(), undefined, true);
  }

  /** Send `sql` through the hooks. `ran` is given the answer of the connection, whose failure is thrown. @returns Did a hook pass it on? */
  // @implements MW-1-1
  private async pass(sql: string, ran: (answer: A) => void): Promise<boolean> {
    const hooks = this.hooks();
    if (hooks === undefined) {
      this.sent = true;
      ran(await this.send(sql));
      return true;
    }
    let last: Promise<A> | undefined;
    try {
      await hooks(sql, (s, p) => (last = this.send(s, p).then((answer) => (ran(answer), answer))));
    } finally {
      this.sent = last !== undefined;
      await last?.catch(() => undefined); // a hook need not wait for it
    }
    await last;
    return this.sent;
  }

  // @implements MW-1-1, TX-10
  async begin(statements: readonly string[]): Promise<void> {
    for (const sql of statements) {
      if (!(await this.pass(sql, () => (this.begun = this.open = sql === statements[statements.length - 1])))) throw notPassedOn(sql);
    }
  }

  /** @param failure The last failure of a statement of the transaction ({@link assertCommitted}). */
  // @implements MW-1-1, TX-13
  async commit(failure: unknown): Promise<void> {
    if (this.lost) throw new TransactionRolledBackError(failure, true);
    if (this.endedByOwn) return;
    let answer: A | undefined;
    const sent = await this.pass('COMMIT', (a) => {
      answer = a;
      this.open = false;
      this.committed ||= a?.command !== 'ROLLBACK';
    });
    this.withheld = !sent;
    if (!sent) throw notPassedOn('COMMIT');
    assertCommitted(answer, failure);
  }

  // @implements MW-1-1, TX-4
  async rollback(): Promise<void> {
    if (this.endedByOwn) return;
    try {
      await this.pass('ROLLBACK', () => (this.open = false));
    } finally {
      if (!this.sent) await this.rollBackUnseen();
    }
  }

  /** End a transaction that failed. It stays {@link open} when its ROLLBACK fails. */
  // @implements MW-1-1, TX-4
  async undo(): Promise<void> {
    if (!this.open) return;
    await (this.withheld ? this.rollBackUnseen() : this.rollback()).catch(() => undefined);
  }

  /** ROLLBACK on the connection itself, past the hooks. */
  // @implements MW-1-1
  private async rollBackUnseen(): Promise<void> {
    await this.send('ROLLBACK');
    this.open = false;
  }
}

/** PostgreSQL's answer to a statement after the one whose failure undid the transaction. */
// @implements TX-13
const IN_FAILED_TRANSACTION = '25P02';

/**
 * The gate through which a transaction body reaches its connection (v1 `DBModel.transaction` and scp
 * `withTransactionAsync` both use it). BEGIN/COMMIT/ROLLBACK do not go through it.
 *
 * - {@link TransactionGuard.run} counts a query while it is unfinished. After the body settled it does not
 *   start the query: it logs the failure (`logger.error`) and returns a promise rejected with
 *   {@link TransactionClosedError} that already has a no-op catch, so a caller that forgot to `await` it
 *   does not raise `unhandledRejection` (which would stop the process); an awaiting caller still receives it.
 * - {@link TransactionGuard.settle} runs the body. When the body settles, the gate closes and the
 *   unfinished queries are waited for (so a ROLLBACK sent afterwards follows them); if the body succeeded
 *   but one was unfinished, it throws {@link TransactionClosedError} so the transaction rolls back. If the
 *   body failed and one was unfinished, it throws the same error with the body's error as its `cause`
 *   (not retried, whatever the body's error was); with none unfinished the body's error is thrown as is.
 * - When a failure ended the whole transaction ({@link TransactionConnection.transactionEnded}), the statements after it
 *   are not started, since each would be committed by itself: one that would overlap a running statement waits for it
 *   first, and does not count as unfinished. A COMMIT then would report what was not saved:
 *   {@link TransactionGuard.assertOpen}, called before it, throws {@link TransactionRolledBackError}.
 * - After a COMMIT or a ROLLBACK of the body itself, a write is not started ({@link TransactionControl.refusal}).
 *   {@link TransactionGuard.failure} is the last failure of a statement.
 */
// @implements TX-2, TX-3, TX-13
export interface TransactionGuard {
  run<T>(sql: string, query: () => Promise<T>): Promise<T>;
  settle<R>(body: () => Promise<R>): Promise<R>;
  failure(): unknown;
  ended(): boolean;
  assertOpen(): void;
}

// @implements TX-2, TX-2-1, TX-3, TX-3-1, TX-13
export function createTransactionGuard(logger: { error(message: string, ...args: unknown[]): void }, conn: TransactionConnection, control: Pick<TransactionControl<undefined>, 'ran' | 'refusal'>): TransactionGuard {
  let closed = false;
  let ended = false;
  let failure: unknown;
  /** The last statement started. */
  let last: Promise<unknown> | undefined;
  const unfinished = new Set<Promise<unknown>>();
  const track = async <T>(sql: string, started: Promise<T>): Promise<T> => {
    unfinished.add(started);
    try {
      const answer = await started;
      control.ran(sql, false, answer);
      return answer;
    } catch (error) {
      control.ran(sql, true);
      if (!ended && (error as { code?: unknown } | null)?.code !== IN_FAILED_TRANSACTION) failure = error;
      try {
        if (!ended && (await conn.transactionEnded?.(error))) ended = true;
      } catch {
        // The connection is lost too: what comes after fails by itself, and `error` is what the statement failed with
      }
      throw error;
    } finally {
      unfinished.delete(started);
    }
  };
  return {
    run<T>(sql: string, query: () => Promise<T>): Promise<T> {
      if (closed) {
        const error = new TransactionClosedError();
        logger.error(error.message);
        const rejected = Promise.reject<T>(error);
        rejected.catch(() => undefined);
        return rejected;
      }
      const send = (): Promise<T> => {
        const refusal = ended ? new TransactionRolledBackError(failure) : control.refusal(sql);
        return refusal === undefined ? query() : Promise.reject<T>(refusal);
      };
      // Whether the transaction still is there is known once the statement before has ended
      const waits = conn.transactionEnded !== undefined && unfinished.size > 0;
      const sent = track(sql, waits ? last!.then(send, send) : send());
      last = sent;
      return sent;
    },
    async settle<R>(body: () => Promise<R>): Promise<R> {
      let outcome: { value: R } | { error: unknown };
      try {
        outcome = { value: await body() };
      } catch (error) {
        outcome = { error };
      }
      closed = true;
      const pending = [...unfinished];
      await Promise.allSettled(pending);
      if (pending.length > 0 && !ended) { // after `ended`, what was waiting was never sent
        throw new TransactionClosedError(true, 'error' in outcome ? { cause: outcome.error } : undefined);
      }
      if ('error' in outcome) throw outcome.error;
      return outcome.value;
    },
    failure: () => failure,
    ended: () => ended,
    assertOpen() {
      if (ended) throw new TransactionRolledBackError(failure);
    },
  };
}

/** Receive the 'error' of an idle client of a pg Pool (a closed idle connection must not crash the process). */
// @implements TX-5-1
export function guardIdlePoolErrors(
  pool: { on(event: 'error', listener: (err: Error) => void): unknown },
  logger: { warn(message: string, ...args: unknown[]): void },
): void {
  pool.on('error', (err) => logger.warn('Pool idle client error', err));
}
