/**
 * What generated code sends its SQL through. A statement whose text is fixed is prepared once
 * ({@link SqlRuntime.statement}) and sent per call. It meets the database at the seam of `./exec-context`.
 */

import {
  type AsyncExecutionContext,
  type ExecutionContext,
  type RunInfo,
  type StatementIntent,
  checkWriteAllowed,
  executeAsync,
  executeSafe,
  run,
  runAsync,
} from './exec-context';
import type { Dialect } from './makesql/handler';
import { renderPlaceholders } from './makesql/handler';
import { resolvePgArrayCast } from './makesql/compile-relation';
import { encodeJsonArrayParam } from './makesql/json-array';
import { assertRelationHardLimit, type RelationGuard } from './limit-config';

/**
 * One OPTIONAL predicate of a read: its SQL text, the values it binds, and whether this call skips it. Every
 * fragment has all three, so a plan is a list of one shape.
 */
export interface DynamicWhereFrag {
  readonly skipped: boolean;
  readonly sql: string;
  readonly params: readonly unknown[];
}

/**
 * What finishes a read with optional predicates. The statement stops at the end of its WHERE, where the SELECT
 * builder put it, so nothing has to look for the place: `lead` joins the first predicate that is not skipped
 * (`AND` when the statement has a WHERE already, `WHERE` when it has none), and `tail` follows the last.
 */
export interface DynamicWherePlan {
  readonly frags: readonly DynamicWhereFrag[];
  readonly lead: string;
  readonly tail: string;
  /** The values of the tail's own placeholders (a bound page), which bind last. */
  readonly tailParams: readonly unknown[];
}

/** A statement ready to be sent, and what it asks of its connection. */
export interface SqlStatement {
  /** The text as it was declared, with `?`. */
  readonly text: string;
  /** The text with the placeholders of the dialect. */
  readonly sql: string;
  readonly intent: StatementIntent;
  /** The most rows the statement may return. */
  readonly guard?: RelationGuard;
}

/** What a statement is besides its text: a write or a read, and the NAMED database it belongs to. */
export interface StatementOptions {
  readonly write?: boolean;
  readonly db?: string | null;
  readonly guard?: RelationGuard;
}

/** The outcome of a write that returns no rows, in bc's `int` value model. */
export type WriteSummary = { changes: bigint; lastInsertRowid: bigint };

/** The rows of one statement, each by column name. */
type RowRecord = Record<string, unknown>;

/** Render `?`→`$N` for PostgreSQL and carry the ONE {@link StatementIntent} the seams route by. */
function toStatement(dialect: Dialect, sql: string, { write = false, db, guard }: StatementOptions = {}): SqlStatement {
  // An absent `db` is left out, so a single-DB intent has no key for it.
  const intent = db == null ? { write } : { write, db };
  return { text: sql, sql: renderPlaceholders(sql, dialect), intent, ...(guard === undefined ? {} : { guard }) };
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
  const bound: unknown[] = [];
  params.forEach((p, i) => {
    if (!Array.isArray(p) || (dialect === 'postgres' && !isTupleSet(p, sql, i))) {
      bound.push(p);
      return;
    }
    // A statement can bind one list in several places (SQLite's batch UPDATE does): its text is written once.
    const text = bound[params.indexOf(p)];
    bound.push(typeof text === 'string' ? text : encodeJsonArrayParam(dialect, p));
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

/**
 * Finish a statement whose optional predicates this call decides. `text` ends at the statement's WHERE: the
 * predicates that are not skipped continue it, and the plan's tail follows. The values keep the same order.
 */
// @implements FR-708
export function continueWhere(text: string, params: readonly unknown[], where: DynamicWherePlan): { sql: string; params: unknown[] } {
  const present = where.frags.filter((f) => !f.skipped);
  const clause = present.length === 0 ? '' : ` ${where.lead} ${present.map((f) => f.sql).join(' AND ')}`;
  return { sql: text + clause + where.tail, params: [...params, ...present.flatMap((f) => f.params), ...where.tailParams] };
}

/** The statement and the values of one call of `queryWhere`. */
function withWhere(dialect: Dialect, statement: SqlStatement, params: readonly unknown[], where: DynamicWherePlan): [SqlStatement, unknown[]] {
  const finished = continueWhere(statement.text, params, where);
  return [{ ...statement, text: finished.sql, sql: renderPlaceholders(finished.sql, dialect) }, finished.params];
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
    if (statement.intent.write) checkWriteAllowed(this.exec, 'write');
    const { sql, bound } = bindValues(this.dialect, statement.sql, params);
    const rows = executeSafe(this.exec, sql, bound, statement.intent) as RowRecord[];
    if (statement.guard !== undefined) assertRelationHardLimit(rows, statement.guard);
    return rows;
  }

  /** {@link query}, with the optional predicates of `where` that this call declares. */
  queryWhere(statement: SqlStatement, params: readonly unknown[], where: DynamicWherePlan): RowRecord[] {
    return this.query(...withWhere(this.dialect, statement, params, where));
  }

  /** Run a write that returns no rows. */
  run(statement: SqlStatement, params: readonly unknown[]): WriteSummary {
    if (statement.intent.write) checkWriteAllowed(this.exec, 'write');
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
    if (statement.intent.write) checkWriteAllowed(this.exec, 'write');
    const { sql, bound } = bindValues(this.dialect, statement.sql, params);
    const rows = (await executeAsync(this.exec, sql, bound, statement.intent, 'server-text')) as RowRecord[];
    if (statement.guard !== undefined) assertRelationHardLimit(rows, statement.guard);
    return rows;
  }

  /** {@link query}, with the optional predicates of `where` that this call declares. */
  queryWhere(statement: SqlStatement, params: readonly unknown[], where: DynamicWherePlan): Promise<RowRecord[]> {
    return this.query(...withWhere(this.dialect, statement, params, where));
  }

  /** Run a write that returns no rows. */
  async run(statement: SqlStatement, params: readonly unknown[]): Promise<WriteSummary> {
    if (statement.intent.write) checkWriteAllowed(this.exec, 'write');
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
