/**
 * The functions a generated module calls to run its statements. A statement whose text is fixed is prepared once,
 * when the module is loaded ({@link statement}), and sent per call on the context {@link withAmbientContext} bound.
 * It meets the database at the seam of `./exec-context`. The functions named `…Sync` are SQLite's.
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
import { currentScope } from './scope';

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
  readonly dialect: Dialect;
  readonly intent: StatementIntent;
  /** The most rows the statement may return. */
  readonly guard?: RelationGuard;
}

/** What a statement is besides its text: its dialect, a write or a read, and the NAMED database it belongs to. */
export interface StatementOptions {
  readonly dialect: Dialect;
  readonly write?: boolean;
  readonly db?: string | null;
  readonly guard?: RelationGuard;
}

/** The outcome of a write that returns no rows, in bc's `int` value model. */
export type WriteSummary = { changes: bigint; lastInsertRowid: bigint };

/** The rows of one statement, each by column name. */
export type RowRecord = Record<string, unknown>;

/** Prepare a statement: render `?`→`$N` for PostgreSQL and carry the ONE {@link StatementIntent} the seams route by. */
export function statement(sql: string, { dialect, write = false, db, guard }: StatementOptions): SqlStatement {
  // An absent `db` is left out, so a single-DB intent has no key for it.
  const intent = db == null ? { write } : { write, db };
  return { text: sql, sql: renderPlaceholders(sql, dialect), dialect, intent, ...(guard === undefined ? {} : { guard }) };
}

/**
 * Bind the values of one call: resolve the PostgreSQL array casts their elements decide, and encode every
 * list for the driver.
 *
 * A list (a key set, an IN-list, a batch) binds as ONE param: the raw array on PostgreSQL, a JSON string on
 * MySQL / SQLite. A TUPLE SET (a composite key set, whose elements are arrays) binds as the JSON string on
 * every dialect, since its batch expands that one param on the server.
 */
function bindValues(dialect: Dialect, text: string, params: readonly unknown[]): { sql: string; bound: unknown[] } {
  if (!params.some((p) => Array.isArray(p))) return { sql: text, bound: params as unknown[] };
  let sql = text;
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
    const written = bound[params.indexOf(p)];
    bound.push(typeof written === 'string' ? written : encodeJsonArrayParam(dialect, p));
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
  const { sql, intent } = statement(p.sql, { dialect, write: p.write, db: p.db });
  return { ...bindValues(dialect, sql, p.params), intent };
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
function withWhere(prepared: SqlStatement, params: readonly unknown[], where: DynamicWherePlan): [SqlStatement, unknown[]] {
  const finished = continueWhere(prepared.text, params, where);
  return [{ ...prepared, text: finished.sql, sql: renderPlaceholders(finished.sql, prepared.dialect) }, finished.params];
}

/** The context {@link withAmbientContext} bound. Without one there is no connection to run on. */
function boundContext<C extends ExecutionContext | AsyncExecutionContext>(): C {
  const ctx = currentScope()?.bound;
  if (ctx === undefined) {
    throw new Error('scp leaf: a statement ran with no bound execution context — call the generated function inside withAmbientContext(ctx, fn)');
  }
  return ctx as C;
}

/** The rows of a read, or of a write that returns them. A JSON, an interval and an array's elements keep the server's text. */
export async function query(prepared: SqlStatement, params: readonly unknown[]): Promise<RowRecord[]> {
  const ctx = boundContext<AsyncExecutionContext>();
  if (prepared.intent.write) checkWriteAllowed(ctx, 'write');
  const { sql, bound } = bindValues(prepared.dialect, prepared.sql, params);
  const rows = (await executeAsync(ctx, sql, bound, prepared.intent, 'server-text')) as RowRecord[];
  if (prepared.guard !== undefined) assertRelationHardLimit(rows, prepared.guard);
  return rows;
}

/** {@link query}, with the optional predicates of `where` that this call declares. */
export function queryWhere(prepared: SqlStatement, params: readonly unknown[], where: DynamicWherePlan): Promise<RowRecord[]> {
  return query(...withWhere(prepared, params, where));
}

/** Run a write that returns no rows. */
export async function exec(prepared: SqlStatement, params: readonly unknown[]): Promise<WriteSummary> {
  const ctx = boundContext<AsyncExecutionContext>();
  checkWriteAllowed(ctx, 'write');
  const { sql, bound } = bindValues(prepared.dialect, prepared.sql, params);
  return writeSummary(await runAsync(ctx, sql, bound, prepared.intent));
}

/** {@link query} on SQLite. Every integer arrives as a bigint. */
export function querySync(prepared: SqlStatement, params: readonly unknown[]): RowRecord[] {
  const ctx = boundContext<ExecutionContext>();
  if (prepared.intent.write) checkWriteAllowed(ctx, 'write');
  const { sql, bound } = bindValues(prepared.dialect, prepared.sql, params);
  const rows = executeSafe(ctx, sql, bound, prepared.intent) as RowRecord[];
  if (prepared.guard !== undefined) assertRelationHardLimit(rows, prepared.guard);
  return rows;
}

/** {@link queryWhere} on SQLite. */
export function queryWhereSync(prepared: SqlStatement, params: readonly unknown[], where: DynamicWherePlan): RowRecord[] {
  return querySync(...withWhere(prepared, params, where));
}

/** {@link exec} on SQLite. */
export function execSync(prepared: SqlStatement, params: readonly unknown[]): WriteSummary {
  const ctx = boundContext<ExecutionContext>();
  checkWriteAllowed(ctx, 'write');
  const { sql, bound } = bindValues(prepared.dialect, prepared.sql, params);
  return writeSummary(run(ctx, sql, bound, prepared.intent));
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
