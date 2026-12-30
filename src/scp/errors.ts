/**
 * litedbmodel v2 SCP — failures of the database.
 *
 * {@link dbErrorCode} reads the number a database gives a failure (the SQLite `SQLITE_*` code, the
 * PostgreSQL SQLSTATE, the MySQL errno); {@link failureOfCode} says from it whether re-running the
 * transaction can succeed (`isRetryableTxError`) and whether the connection is lost
 * (`isConnectionError`). A failure that carries a number is decided by the number only; the message is
 * read only for a failure without one. A failure of the driver reaches the caller as the driver threw it.
 */

/** What the runtime does with a failure: raise it, retry it, or go on. */
// @implements TX-14
export type PolicyKind = 'fail' | 'retry' | 'continue';

/** The SCP failure kinds litedbmodel maps SQL driver errors to. */
// @implements TX-14
export type SqlFailureKind =
  | 'constraint_violation' // UNIQUE / PRIMARY KEY / CHECK / NOT NULL — a durable data conflict
  | 'foreign_key_violation' // FK constraint — a referential-integrity conflict
  | 'retryable' // BUSY / LOCKED — a transient contention error (Policy Kind: retry)
  | 'driver_error'; // anything else — loud, non-retryable

/**
 * A mapped SCP failure: the SCP `kind`, the honored `PolicyKind`, the original SQLite
 * `code`, and a human message. Thrown at the runtime boundary.
 */
// @implements TX-14
export class SqlFailure extends Error {
  // @implements TX-14
  constructor(
    readonly kind: SqlFailureKind,
    readonly policy: PolicyKind,
    readonly sqliteCode: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'SqlFailure';
  }
}

/** The one an application catches: `e instanceof LimitExceededError`. */
export { LimitExceededError } from '../types';
// @implements LIMIT-1
export type LimitExceededContext = 'find' | 'relation';

/** A PostgreSQL SQLSTATE: a class of two characters (a digit first, or F0 / HV / P0 / XX), then three. */
// @implements TX-14
const SQLSTATE = /^(?:[0-9][0-9A-Z]|F0|HV|P0|XX)[0-9A-Z]{3}$/;

/**
 * The number the database gave the failure `e`, with the database it comes from: `sqlite:SQLITE_…`
 * (better-sqlite3 `code`), `mysql:<errno>` (mysql2 `errno`), `postgres:<SQLSTATE>` (`pg` `code`).
 * `undefined` for a failure that carries none (a lost connection, an error of the library).
 */
// @implements TX-14
export function dbErrorCode(e: unknown): string | undefined {
  if (typeof e !== 'object' || e === null) return undefined;
  const { code, errno } = e as { code?: unknown; errno?: unknown };
  if (typeof code === 'string' && code.startsWith('SQLITE_')) return `sqlite:${code}`;
  // A system error of Node carries a negative errno; a MySQL server's is positive.
  if (typeof errno === 'number' && errno > 0) return `mysql:${errno}`;
  if (typeof code === 'string' && SQLSTATE.test(code)) return `postgres:${code}`;
  return undefined;
}

/** The numbers ({@link dbErrorCode}) of a failure a transaction may run again for. */
// @implements TX-14
const BY_CODE: Readonly<Record<string, 'retryable' | 'connection'>> = {
  'postgres:40001': 'retryable', // serialization_failure
  'postgres:40P01': 'retryable', // deadlock_detected
  'postgres:57P01': 'connection', // admin_shutdown: the server ended the connection
  'mysql:4031': 'connection', // ER_CLIENT_INTERACTION_TIMEOUT: the server ended the connection, which nobody used
  'mysql:1205': 'retryable', // ER_LOCK_WAIT_TIMEOUT
  'mysql:1213': 'retryable', // ER_LOCK_DEADLOCK
};

/** What the number `code` ({@link dbErrorCode}) says: a transient failure, a lost connection, or neither. */
// @implements TX-14
export function failureOfCode(code: string): 'retryable' | 'connection' | undefined {
  return Object.prototype.hasOwnProperty.call(BY_CODE, code) ? BY_CODE[code] : undefined;
}
