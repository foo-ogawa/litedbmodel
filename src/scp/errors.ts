/**
 * litedbmodel v2 SCP — what a failed statement was (spec §11 item 5).
 *
 * {@link sqlFailureOf} classifies a driver's error; {@link mapSqliteError} turns it into the failure a write plan throws,
 * the SCP {@link SqlFailure}: a structured Failure with a stable `kind` and the bc
 * Execution-Plan {@link PolicyKind} the runtime honors (fail / retry / continue). The
 * handler returns `{ error }` to bc's `runBehavior`; a `fail`-policy node re-throws through
 * `runPlan` (`OP_FAILED`), so the driver surfaces this structured failure at the boundary.
 *
 * The mapping is closed and explicit (no silent catch-all that hides a driver error): an
 * unrecognized code maps to `kind: 'driver_error'` with `policy: 'fail'` — loud, and
 * carrying the original code + message for diagnosis.
 */

import { statementError } from '../connection-errors';
import type { PolicyKind } from 'behavior-contracts/runtime';

/** The SCP failure kinds litedbmodel maps SQL driver errors to (spec §11 item 5). */
export type SqlFailureKind =
  | 'constraint_violation' // UNIQUE / PRIMARY KEY / CHECK / NOT NULL — a durable data conflict
  | 'foreign_key_violation' // FK constraint — a referential-integrity conflict
  | 'retryable' // BUSY / LOCKED — a transient contention error (Policy Kind: retry)
  | 'driver_error' // anything else — loud, non-retryable
  | 'write_outside_transaction' // refused before it was sent: no transaction is open where the write runs
  | 'transaction_rolled_back' // the database undid the transaction, whose function caught the failure and went on (`retryable` when that one is)
  | 'write_in_read_only_context'; // refused before it was sent: inside `withWriter` / `withReadOnly`

/**
 * A mapped SCP failure: the SCP `kind`, the honored bc `PolicyKind`, the original SQLite
 * `code`, and a human message. Thrown at the runtime boundary (or carried as `{error}`
 * into `runBehavior` for Policy-Kind interpretation by `runPlan`).
 */
export class SqlFailure extends Error {
  constructor(
    readonly kind: SqlFailureKind,
    readonly policy: PolicyKind,
    readonly sqliteCode: string | undefined,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'SqlFailure';
  }
}

/**
 * The context a {@link LimitExceededError} was raised from (spec §E-2 / v1 `LimitExceededError`).
 *   - `'find'`   — a top-level read (find/read) exceeded `findHardLimit`. The read injects
 *     `LIMIT hardLimit + 1` when the author set no explicit limit, so the reported `count` is the
 *     N+1 fetch size: the TOTAL is only known to be MORE than `hardLimit`.
 *   - `'relation'` — a hasMany relation batch exceeded `hasManyHardLimit`. The batch is fetched in
 *     full (no N+1), so the reported `count` is the EXACT batch total.
 */
export type LimitExceededContext = 'find' | 'relation';

/** A statement whose declaration fixes its row count returned another number of rows. */
// @implements FR-404
export class RowCountError extends Error {
  override readonly name = 'RowCountError';
}

/**
 * The SHARED cross-language runaway-prevention contract (Phase E-2, epic #74; v1 parity —
 * `DBModel` find hard-limit + `_selectForRelation`). Thrown by the TS runtime post-fetch guard when
 * a read / relation batch returns MORE rows than the configured hard limit, so an accidental
 * missing-WHERE / N+1 pattern fails LOUD instead of loading an unbounded result.
 *
 * This is the REFERENCE error shape the rust/go/py/php ports (#100-103) mirror byte-for-byte:
 *   - fields: `limit` (the cap), `count` (rows fetched — see {@link LimitExceededContext}),
 *     `context` (`'find'` | `'relation'`), `model` (the read/parent model), `relation?`
 *     (the relation name, `'relation'` context only);
 *   - message: `Query limit exceeded: <where> returned <count-phrase> records, but limit is
 *     <limit>. This usually indicates a missing WHERE clause or an N+1 query pattern. Set a higher
 *     limit or use pagination.` — `find` reports `more than <limit>` (N+1 fetch), `relation`
 *     reports the exact `<count>`.
 *
 * NOT a {@link SqlFailure}: a runaway guard is a litedbmodel-level policy error, not a mapped driver
 * failure, and it carries no `SQLITE_*` code (so `reErrorToSqlFailure` propagates it unchanged).
 */
// @implements FR-404
export class LimitExceededError extends Error {
  constructor(
    readonly limit: number,
    /**
     * Rows fetched. `find` context: the `LIMIT hardLimit + 1` fetch size (the true total is only
     * known to EXCEED `limit`). `relation` context: the EXACT batch-total row count.
     */
    readonly count: number,
    readonly context: LimitExceededContext,
    readonly model?: string,
    readonly relation?: string,
  ) {
    const where =
      context === 'find'
        ? `find() on ${model ?? 'unknown'}`
        : `relation '${relation ?? 'unknown'}' on ${model ?? 'unknown'}`;
    const countPhrase = context === 'find' ? `more than ${limit}` : `${count}`;
    super(
      `Query limit exceeded: ${where} returned ${countPhrase} records, ` +
        `but limit is ${limit}. This usually indicates a missing WHERE clause or ` +
        `an N+1 query pattern. Set a higher limit or use pagination.`,
    );
    this.name = 'LimitExceededError';
  }
}

/** Which constraint a statement broke. */
export type SqlConstraint = 'unique' | 'foreign_key' | 'not_null' | 'check';

/** What the database answered a statement with, classified the same way for every database. */
export interface SqlFailureInfo {
  readonly kind: SqlFailureKind;
  /** Absent when no constraint was broken, or one of another sort. */
  readonly constraint?: SqlConstraint;
  /** PostgreSQL's SQLSTATE, MySQL's error number, or SQLite's `SQLITE_*` name. Empty for an error of this package. */
  readonly code: string;
  /** The driver's own error, or that of this package. */
  readonly cause: Error;
}

type FailureClass = readonly [kind: SqlFailureKind, constraint?: SqlConstraint];
const UNIQUE: FailureClass = ['constraint_violation', 'unique'];
const FOREIGN_KEY: FailureClass = ['foreign_key_violation', 'foreign_key'];
const NOT_NULL: FailureClass = ['constraint_violation', 'not_null'];
const CHECK: FailureClass = ['constraint_violation', 'check'];
const OTHER_CONSTRAINT: FailureClass = ['constraint_violation'];
const RETRYABLE: FailureClass = ['retryable'];

/** The one table from a database's code to a class. The codes of the three databases do not overlap. */
const FAILURE_CLASSES: ReadonlyMap<string, FailureClass> = new Map([
  // PostgreSQL SQLSTATE
  ['23505', UNIQUE], ['23503', FOREIGN_KEY], ['23001', FOREIGN_KEY], ['23502', NOT_NULL], ['23514', CHECK],
  ['23P01', OTHER_CONSTRAINT], ['23000', OTHER_CONSTRAINT],
  ['40001', RETRYABLE], ['40P01', RETRYABLE],
  // MySQL / MariaDB error number. 1364 is a column that has no default and was given no value.
  ['1062', UNIQUE], ['1022', UNIQUE], ['1169', UNIQUE], ['1586', UNIQUE],
  ['1451', FOREIGN_KEY], ['1452', FOREIGN_KEY], ['1216', FOREIGN_KEY], ['1217', FOREIGN_KEY],
  ['1048', NOT_NULL], ['1364', NOT_NULL], ['3819', CHECK], ['4025', CHECK],
  ['1213', RETRYABLE], ['1205', RETRYABLE],
  // SQLite
  ['SQLITE_CONSTRAINT_UNIQUE', UNIQUE], ['SQLITE_CONSTRAINT_PRIMARYKEY', UNIQUE], ['SQLITE_CONSTRAINT_FOREIGNKEY', FOREIGN_KEY],
  ['SQLITE_CONSTRAINT_NOTNULL', NOT_NULL], ['SQLITE_CONSTRAINT_CHECK', CHECK],
  ['SQLITE_BUSY', RETRYABLE], ['SQLITE_LOCKED', RETRYABLE],
]);

/** The errors of this package that say what became of a write, by name as `SqlFailure` is. */
const OWN_ERRORS: ReadonlyMap<string, SqlFailureKind> = new Map([
  ['WriteOutsideTransactionError', 'write_outside_transaction'],
  ['WriteInReadOnlyContextError', 'write_in_read_only_context'],
  ['TransactionRolledBackError', 'transaction_rolled_back'],
]);

/** The database's code on a driver's error, or `undefined` when the error is not a database's answer. */
function databaseCode(e: Error): string | undefined {
  const { code, errno, severity, sqlState } = e as { code?: unknown; errno?: unknown; severity?: unknown; sqlState?: unknown };
  if (typeof code === 'string' && code.startsWith('SQLITE_')) return code; // better-sqlite3
  if (typeof code === 'string' && typeof severity === 'string') return code; // pg
  if (typeof errno === 'number' && typeof sqlState === 'string') return String(errno); // mysql2
  return undefined;
}

/**
 * Tell what a failure of generated code, of a transaction or of `DBModel` was: which constraint it broke, or
 * whether a retry can succeed. The error itself is the driver's own and stays as it was thrown. `undefined`
 * when it is neither the database's answer nor a write refused for want of a transaction (a lost connection, an error
 * of the application).
 */
// @implements FR-401, FR-402
export function sqlFailureOf(thrown: unknown): SqlFailureInfo | undefined {
  const e = statementError(thrown);
  // By name: the package's two entry points carry a copy of the class each
  const cause = e instanceof Error && e.name === 'SqlFailure' ? e.cause : e;
  if (!(cause instanceof Error)) return undefined;
  const refused = OWN_ERRORS.get(cause.name);
  if (refused !== undefined) {
    const retry = refused === 'transaction_rolled_back' && sqlFailureOf(cause.cause)?.kind === 'retryable';
    return { kind: retry ? 'retryable' : refused, code: '', cause };
  }
  const code = databaseCode(cause);
  if (code === undefined) return undefined;
  const [kind, constraint] = FAILURE_CLASSES.get(code) ?? (code.startsWith('SQLITE_CONSTRAINT') ? OTHER_CONSTRAINT : ['driver_error']);
  return { kind, ...(constraint === undefined ? {} : { constraint }), code, cause };
}

/**
 * Map a driver error to the {@link SqlFailure} a write plan throws, with the driver's error as its `cause`.
 * A constraint failure is not retried; `retryable` is.
 *
 * The message is the driver's own; a SQLite failure's starts with its `SQLITE_*` code.
 */
export function mapSqliteError(e: unknown): SqlFailure {
  const failure = sqlFailureOf(e);
  const kind = failure?.kind ?? 'driver_error';
  const policy = kind === 'retryable' ? 'retry' : 'fail';
  const message = e instanceof Error ? e.message : String(e);
  if (!failure?.code.startsWith('SQLITE_')) return new SqlFailure(kind, policy, undefined, message, { cause: e });
  return new SqlFailure(kind, policy, failure.code, `[${failure.code}] ${message}`, { cause: e });
}
