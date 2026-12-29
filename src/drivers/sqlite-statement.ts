/**
 * litedbmodel - the prepared statements of a SQLite connection
 *
 * A statement is prepared once on a connection and runs again as long as it is kept: SQLite itself prepares it anew after a
 * change to a table. `DBModel` (`sqlite.ts`) and the generated code (`../scp/exec-context.ts`) both take it from here.
 */

/** How many statements a connection keeps of each kind; the one prepared first goes first. */
// @implements PERF-1
const KEPT = 128;

/** By connection, the statements that give an integer as a `number`, and those that give a `bigint`. */
// @implements PERF-1, COL-3
const prepared = new WeakMap<object, readonly [Map<string, unknown>, Map<string, unknown>]>();

/** The statement `sql` of `db`. With `exact`, its integers are `bigint`s, where the driver has them. */
// @implements PERF-1, COL-3
export function statementOn<S extends { safeIntegers?(exact: boolean): unknown }>(db: { prepare(sql: string): S }, sql: string, exact: boolean): S {
  let kinds = prepared.get(db);
  if (kinds === undefined) prepared.set(db, (kinds = [new Map(), new Map()]));
  const kept = kinds[exact ? 1 : 0] as Map<string, S>;
  let statement = kept.get(sql);
  if (statement === undefined) {
    statement = db.prepare(sql);
    if (exact) statement.safeIntegers?.(true);
    if (kept.size === KEPT) kept.delete(kept.keys().next().value!);
    kept.set(sql, statement);
  }
  return statement;
}
