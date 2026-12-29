/**
 * litedbmodel v2 SCP — a statement given as text, run THROUGH the exec-context seam, so that the middlewares, the
 * connection routing and an ambient transaction apply to it as to every statement the library builds.
 */

import {
  type ExecutionContext,
  type AsyncExecutionContext,
  type Rows,
  type RunInfo,
  type StatementIntent,
  execute as seamExecute,
  run as seamRun,
  executeAsync as seamExecuteAsync,
  runAsync as seamRunAsync,
} from './exec-context';
import { LIST_FORMS } from './makesql/json-array';

/**
 * Does `sql` return rows (SELECT / …RETURNING / WITH…SELECT / SHOW / PRAGMA / VALUES)? This decides how
 * the result is read (`execute` vs `run`); it is NOT "is the statement read-only" — see
 * {@link isReadOnlyStatement}.
 */
// @implements RAW-2
function returnsRows(sql: string): boolean {
  return /^\s*(select|with|show|pragma|values|explain|table)\b/i.test(sql) || /\breturning\b/i.test(sql);
}

/**
 * Is `sql` certainly a read-only statement — may it go to the reader? This decides reader routing for a
 * raw statement (`DBModel.execute`, {@link rawExecute}). Anything not certain is a write (writer):
 *   - a row lock (`FOR UPDATE` / `FOR NO KEY UPDATE` / `FOR SHARE` / `FOR KEY SHARE` /
 *     `LOCK IN SHARE MODE`) or an `INTO` anywhere ⇒ write (it locks rows or writes a table / variable);
 *   - starts with select / show / pragma / values / table and has no `RETURNING` ⇒ read;
 *   - starts with `with` or `explain` ⇒ read only if it contains no insert / update / delete / merge
 *     word (`EXPLAIN ANALYZE DELETE …` executes the statement; a data-modifying CTE writes);
 *   - anything else (INSERT / UPDATE / DELETE …, DDL, maintenance) ⇒ write.
 * Whether a statement may be re-sent after a connection error is a different question:
 * {@link isResendableStatement}.
 */
// @implements SQL-3, TX-9-1
export function isReadOnlyStatement(sql: string): boolean {
  if (/\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b|\block\s+in\s+share\s+mode\b|\binto\b/i.test(sql)) return false;
  if (/^\s*(with|explain)\b/i.test(sql)) return !/\b(insert|update|delete|merge)\b/i.test(sql);
  return /^\s*(select|show|pragma|values|table)\b/i.test(sql) && !/\breturning\b/i.test(sql);
}

/**
 * SQL grammar keywords that take a parenthesis (`IN (…)`, `EXISTS (…)`, `OVER (…)`, `AS (…)`, …): a bare
 * one of these before `(` is not a function call. This is NOT a list of side-effect-free functions —
 * every other name before `(` (`COUNT(*)` included) is a function call.
 */
// @implements SQL-3, TX-8
const PAREN_KEYWORDS = new Set([
  'all', 'and', 'any', 'array', 'as', 'between', 'by', 'case', 'distinct', 'else', 'except', 'exists',
  'explain', 'filter', 'from', 'group', 'having', 'ilike', 'in', 'intersect', 'is', 'join', 'lateral',
  'like', 'limit', 'materialized', 'not', 'offset', 'on', 'or', 'over', 'row', 'select', 'some', 'then',
  'union', 'using', 'values', 'when', 'where', 'within',
]);

/** A quoted string or name, or a comment. To MySQL `--` starts a comment only before a space. */
// @implements SQL-3
const QUOTED_OR_COMMENT = /'[^']*'|"[^"]*"|`[^`]*`|--(?=\s|$)[^\r\n]*|\/\*[\s\S]*?\*\//g;

/**
 * `sql` with a space for each comment. Where the text alone does not say what a comment is (`#`, a backslash, a dollar
 * quote, a `--` with no space after it, a comment in a comment, a carriage return with no line feed after it, which ends
 * a line comment on some servers only), a text without a `(`, which calls nothing, is returned as it is written, and one
 * with a `(` gives `undefined`. So does a comment the server runs (`/*!`).
 */
// @implements SQL-3
function withoutComments(sql: string): string | undefined {
  if (!/--|\/\*|#/.test(sql)) return sql;
  if (/\/\*M?!/.test(sql)) return undefined;
  let unsure = /#|\\|\r(?!\n)|--(?!\s|$)|\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/.test(sql);
  const text = sql.replace(QUOTED_OR_COMMENT, (token) => {
    if (!token.startsWith('--') && !token.startsWith('/*')) return token;
    if (token.startsWith('/*') && token.includes('/*', 2)) unsure = true;
    return ' ';
  });
  if (!unsure) return text;
  return sql.includes('(') ? undefined : sql;
}

/**
 * May `sql` be re-sent after a connection error? Only a read-only statement ({@link isReadOnlyStatement})
 * that calls no function: the server may have run the first send before the connection dropped, and a
 * function (a user function, `nextval`, …) can write. A word or a quote right before a `(` (a name, bare or
 * quoted, or a string) counts as a call, other than a {@link PAREN_KEYWORDS} word with no `.` before it, and other
 * than in the forms the library itself writes a list with ({@link LIST_FORMS}). When unsure the answer is "not
 * resendable": a `(` inside a string literal counts too, and so does a second statement. Comments are read as spaces
 * ({@link withoutComments}).
 */
// @implements SQL-3, TX-8
export function isResendableStatement(sql: string): boolean {
  const text = withoutComments(sql);
  if (text === undefined || !isReadOnlyStatement(text) || /;\s*\S/.test(text)) return false;
  for (const [, dot, before] of text.replace(LIST_FORMS, '?').matchAll(/(\.\s*)?([\w$\u0080-\uffff]+|["`'])\s*\(/g)) {
    if (dot !== undefined || !PAREN_KEYWORDS.has(before.toLowerCase())) return false;
  }
  return true;
}

/**
 * The raw-statement result: a row list (for a row-returning statement) plus the affected-rows count
 * (mirrors v1 `ExecuteResult { rows, rowCount }`). A non-row statement resolves `rows: []`.
 */
// @implements RAW-2
export interface RawResult {
  readonly rows: Rows;
  readonly rowCount: number | null;
}

/**
 * How {@link rawExecute} runs a statement: `write: true` forces the write intent; `db` names its connection (absent ⇒ the
 * default); `resend` is the {@link StatementIntent.resend} of a row-returning statement ({@link rawExecuteAsync}); `keys` is
 * the {@link StatementIntent.keys} of a write that returns them.
 */
// @implements RAW-2, SQL-3
export interface RawOptions {
  readonly write?: boolean;
  readonly db?: string | null;
  readonly resend?: StatementIntent['resend'];
  readonly keys?: StatementIntent['keys'];
}

/** The intent a raw statement runs with. */
// @implements SQL-3, TX-9-1
function rawIntent(opts: RawOptions, write: boolean): StatementIntent {
  const intent: StatementIntent = opts.db != null ? { write, db: opts.db } : { write };
  return opts.keys === undefined ? intent : { ...intent, keys: opts.keys };
}

/**
 * Raw **synchronous** `execute(sql, params)` THROUGH the seam (design §4 D3): a registered SQL-level
 * middleware intercepts it, connection routing resolves the connection, and an ambient transaction (if
 * the ctx is tx-scoped) applies — because it is the SAME `execute`/`run` seam the ORM uses, not a
 * direct driver call. A row-returning statement runs `execute`; a non-returning one runs `run`. A
 * row-returning statement takes the write intent (writer routing / tx connection) unless it is certainly
 * read-only ({@link isReadOnlyStatement}); `write: true` forces the write intent for any statement.
 */
// @implements RAW-2, SQL-3, TX-9-1
export function rawExecute(ctx: ExecutionContext, sql: string, params: readonly unknown[] = [], opts: RawOptions = {}): RawResult {
  if (returnsRows(sql)) {
    const rows = seamExecute(ctx, sql, params, rawIntent(opts, opts.write === true || !isReadOnlyStatement(sql)));
    return { rows, rowCount: rows.length };
  }
  const info: RunInfo = seamRun(ctx, sql, params, rawIntent(opts, true));
  return { rows: [], rowCount: info.changes };
}

/**
 * Raw **async** `execute(sql, params)` THROUGH the async seam — the live PG / MySQL twin of {@link rawExecute}.
 * `opts.resend` is the {@link StatementIntent.resend} of a row-returning statement.
 */
// @implements RAW-2, SQL-3, TX-9-1
export async function rawExecuteAsync(ctx: AsyncExecutionContext, sql: string, params: readonly unknown[] = [], opts: RawOptions = {}): Promise<RawResult> {
  if (opts.keys !== undefined || returnsRows(sql)) {
    const intent = rawIntent(opts, opts.write === true || !isReadOnlyStatement(sql));
    const rows = await seamExecuteAsync(ctx, sql, params, opts.resend === undefined ? intent : { ...intent, resend: opts.resend });
    return { rows, rowCount: rows.length };
  }
  const info = await seamRunAsync(ctx, sql, params, rawIntent(opts, true));
  return { rows: [], rowCount: info.changes };
}
