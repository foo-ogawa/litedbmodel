/**
 * What generated code sends its SQL through. A statement whose text is fixed is prepared once
 * ({@link SqlRuntime.statement}) and sent per call; the leaf transport (`./leaves`) prepares per call
 * ({@link prepareSql}). Both meet the database at the one seam of `./exec-context`.
 */

import {
  type AsyncExecutionContext,
  type ExecutionContext,
  type RunInfo,
  type StatementIntent,
  executeAsync,
  executeSafe,
  run,
  runAsync,
} from './exec-context';
import type { Dialect } from './makesql/handler';
import { renderPlaceholders } from './makesql/handler';
import { resolvePgArrayCast } from './makesql/compile-relation';
import { encodeJsonArrayParam } from './makesql/json-array';

/** A statement with the placeholders of its dialect, and what it asks of its connection. */
export interface SqlStatement {
  readonly sql: string;
  readonly intent: StatementIntent;
}

/** What a statement is besides its text: a write or a read, and the NAMED database it belongs to. */
export interface StatementOptions {
  readonly write?: boolean;
  readonly db?: string | null;
}

/** The outcome of a write that returns no rows, in bc's `int` value model. */
export type WriteSummary = { changes: bigint; lastInsertRowid: bigint };

/** The rows of one statement, each by column name. */
type RowRecord = Record<string, unknown>;

/** Render `?`→`$N` for PostgreSQL and carry the ONE {@link StatementIntent} the seams route by. */
function toStatement(dialect: Dialect, sql: string, { write = false, db }: StatementOptions = {}): SqlStatement {
  // An absent `db` is left out, so a single-DB intent has no key for it.
  return { sql: renderPlaceholders(sql, dialect), intent: db == null ? { write } : { write, db } };
}

/**
 * Bind the values of one call: resolve the PostgreSQL array casts their elements decide, and encode every
 * list for the driver.
 *
 * A list (a key set, an IN-list, a batch) binds as ONE param: the raw array on PostgreSQL, a JSON string on
 * MySQL / SQLite. A TUPLE SET (a composite key set, whose elements are arrays) binds as the JSON string on
 * every dialect, since its batch expands that one param on the server.
 */
function bindValues(dialect: Dialect, statement: string, params: readonly unknown[]): { sql: string; bound: unknown[] } {
  if (!params.some((p) => Array.isArray(p))) return { sql: statement, bound: params as unknown[] };
  let sql = statement;
  if (dialect === 'postgres') {
    for (const param of params) if (Array.isArray(param)) sql = resolvePgArrayCast(sql, param);
  }
  const bound = params.map((p, i) => {
    if (!Array.isArray(p) || (dialect === 'postgres' && !isTupleSet(p, sql, i))) return p;
    return encodeJsonArrayParam(dialect, p);
  });
  return { sql, bound };
}

/**
 * A composite key set: a list whose elements are the key TUPLES. Every other list holds SCALAR cells, since
 * every non-scalar column class de-boxes to a STRING ({@link import('./coltype').keyArrayElemScalar}).
 *
 * An EMPTY list has no element to tell, so the statement tells: a composite batch expands its param with
 * `json_array_elements`, which rejects PostgreSQL's own empty array text `{}`.
 */
function isTupleSet(param: readonly unknown[], sql: string, index: number): boolean {
  return param.length > 0 ? Array.isArray(param[0]) : sql.includes(`json_array_elements($${index + 1}::json)`);
}

/**
 * Prepare a statement and its values for the seam. The intent is the statement's RUN MODE (a write or a
 * read), NOT whether it returns rows: a RETURNING write runs on the row seam and still routes to the WRITER.
 */
export function prepareSql(p: { sql: string; params: unknown[]; write: boolean; db?: string | null }, dialect: Dialect): { sql: string; bound: unknown[]; intent: StatementIntent } {
  const statement = toStatement(dialect, p.sql, p);
  return { ...bindValues(dialect, statement.sql, p.params), intent: statement.intent };
}

/** Both counts are integers: a driver reports them as a number or a bigint, bc's `int` is a bigint. */
export function writeSummary(info: RunInfo): WriteSummary {
  return { changes: BigInt(info.changes), lastInsertRowid: BigInt(info.lastInsertRowid) };
}

/** The SYNC runtime (SQLite). */
export class SqlRuntime {
  private readonly exec: ExecutionContext;
  readonly dialect: Dialect;

  constructor(ctx: { readonly exec: ExecutionContext; readonly dialect: Dialect }) {
    this.exec = ctx.exec;
    this.dialect = ctx.dialect;
  }

  /** Prepare a statement whose text does not change between calls. */
  statement(sql: string, options?: StatementOptions): SqlStatement {
    return toStatement(this.dialect, sql, options);
  }

  /** The rows of a read, or of a write that returns them. Every integer arrives as a bigint. */
  query(statement: SqlStatement, params: readonly unknown[]): RowRecord[] {
    const { sql, bound } = bindValues(this.dialect, statement.sql, params);
    return executeSafe(this.exec, sql, bound, statement.intent) as RowRecord[];
  }

  /** Run a write that returns no rows. */
  run(statement: SqlStatement, params: readonly unknown[]): WriteSummary {
    const { sql, bound } = bindValues(this.dialect, statement.sql, params);
    return writeSummary(run(this.exec, sql, bound, statement.intent));
  }
}

/** The ASYNC runtime (PostgreSQL / MySQL): the twin of {@link SqlRuntime}. */
export class AsyncSqlRuntime {
  private readonly exec: AsyncExecutionContext;
  readonly dialect: Dialect;

  constructor(ctx: { readonly execAsync: AsyncExecutionContext; readonly dialect: Dialect }) {
    this.exec = ctx.execAsync;
    this.dialect = ctx.dialect;
  }

  /** Prepare a statement whose text does not change between calls. */
  statement(sql: string, options?: StatementOptions): SqlStatement {
    return toStatement(this.dialect, sql, options);
  }

  /** The rows of a read, or of a write that returns them. A JSON, an interval and an array's elements keep the server's text. */
  async query(statement: SqlStatement, params: readonly unknown[]): Promise<RowRecord[]> {
    const { sql, bound } = bindValues(this.dialect, statement.sql, params);
    return (await executeAsync(this.exec, sql, bound, statement.intent, 'server-text')) as RowRecord[];
  }

  /** Run a write that returns no rows. */
  async run(statement: SqlStatement, params: readonly unknown[]): Promise<WriteSummary> {
    const { sql, bound } = bindValues(this.dialect, statement.sql, params);
    return writeSummary(await runAsync(this.exec, sql, bound, statement.intent));
  }
}

/**
 * Start at most `limit` of the given tasks at once, in the order given. The caller awaits the results in its
 * own order, so a task that fails before its turn to be awaited raises no `unhandledRejection`.
 */
export function limitConcurrency(limit: number): <T>(start: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return <T>(start: () => Promise<T>): Promise<T> => {
    const result = new Promise<T>((resolve, reject) => {
      const begin = async (): Promise<void> => {
        running++;
        try {
          resolve(await start());
        } catch (error) {
          reject(error);
        } finally {
          running--;
          waiting.shift()?.();
        }
      };
      if (running < limit) void begin();
      else waiting.push(() => void begin());
    });
    result.catch(() => undefined);
    return result;
  };
}
