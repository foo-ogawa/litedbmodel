/**
 * litedbmodel v2 SCP — SELECT compile → `makeSQL`, reproducing the text of
 * `DBModel._buildSelectSQL` byte-for-byte (the internal builder `find()` uses):
 *
 *   [WITH <cte> AS (…) ]SELECT <cols> FROM <t>[ <join>][ WHERE <cond>]
 *     [ GROUP BY <group>][ ORDER BY <order>][ LIMIT <n>][ OFFSET <n>][ <row lock>][ <append>]
 *
 * A LIMIT/OFFSET a declaration gives, and the LIMIT of `find()`, is an INLINE literal (`LIMIT 10`). Another runtime
 * value, as the OFFSET of `find()`, is bound ({@link BoundCount} → `OFFSET ?`): the same
 * `{sql, params}` bundle with one more `?`. The row-lock tail ({@link lockTail} —
 * ` FOR UPDATE` / ` FOR SHARE`), GROUP BY and the raw `append` tail are the original's exact
 * text. HAVING is carried through `append` (v1 core has no dedicated HAVING; the .rs-only
 * HAVING is not the PG anchor).
 *
 * Param order matches the original exactly: CTE params → JOIN params → WHERE params, then
 * the tail's own bound counts (LIMIT then OFFSET) — the order their `?`s occupy in the text.
 */

import { append } from '../../append';
import { DBConditions, type ConditionObject } from '../../DBConditions';
import { orderToString } from '../../Column';
import type { OrderSpec } from '../../Column';
import type { MakeSQL } from './makesql';
import { formatterFor } from './compile';
import type { ColumnTypes } from './json-array';
import type { Dialect } from './handler';
import type { SqlCastFormatter } from '../../DBValues';
import { Unsupported } from '../unsupported';

/**
 * A LIMIT / OFFSET count BOUND as a parameter (` LIMIT ?`) instead of inlined (` LIMIT 10`).
 *
 * `bind` is the value that fills the placeholder — it joins the bundle's own `params` list at the
 * slot its `?` occupies, exactly like every WHERE value, so the tail needs no vocabulary of its own.
 * A caller that has no VALUE yet (the emitter, which binds a method PARAMETER) passes its parameter
 * sentinel here and reads it back out of `params`.
 */
// @implements COND-3
export interface BoundCount {
  bind: unknown;
}

/** A page count as a parameter: only one {@link pageCountText} takes. */
// @implements COND-3
export function boundCount(clause: 'LIMIT' | 'OFFSET', value: number): BoundCount {
  pageCountText(clause, value);
  return { bind: value };
}

/** Structural guard: a bound count is the `{bind}` wrapper; a static one is a plain number. */
// @implements COND-3
function isBoundCount(c: number | BoundCount): c is BoundCount {
  return typeof c === 'object' && c !== null && 'bind' in c;
}

/** The row-lock request a SELECT carries: an EXCLUSIVE (`FOR UPDATE`) or a SHARED (`FOR SHARE`) lock. */
// @implements CRUD-9
export interface RowLockOptions {
  /** Lock the selected rows EXCLUSIVELY — no other tx may read-for-update or write them. */
  forUpdate?: boolean;
  /** Lock the selected rows for SHARE — concurrent readers may share the lock, writers block. */
  forShare?: boolean;
}

/**
 * A page count rendered INLINE as `LIMIT` / `OFFSET` text. The text becomes part of the statement, so
 * only a non-negative safe integer may reach it: a request value is a string at run time whatever the
 * `number` type says, and `limit: "1; DELETE …"` was spliced into the SQL and ran (#356). The ONE rule
 * for every page count: one written in the text, and one that is a parameter ({@link boundCount}).
 */
// @implements COND-3, SEC-1
export function pageCountText(clause: 'LIMIT' | 'OFFSET', value: unknown): string {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${clause} must be a non-negative integer (got ${typeof value})`);
  }
  return String(value);
}

/**
 * The row-lock tail (` FOR UPDATE` / ` FOR SHARE`, or `''`) — the SINGLE aggregation point both the
 * v1 imperative builder (`DBModel._buildSelectSQL`) and {@link compileSelect} render their locking
 * clause from, so the two texts cannot drift.
 *
 * The two modes are MUTUALLY EXCLUSIVE: SQL has no "lock the same rows both exclusively and shared"
 * form, so requesting both is a hard error rather than a silent precedence (fail-closed — a caller
 * that asked for a share lock must never silently get an exclusive one, or vice versa).
 *
 * SQLite parses NEITHER clause: there the lock is a statement of its own, {@link lockStatement}.
 */
// @implements CRUD-9
export function lockTail(opts: RowLockOptions, dialect: () => Dialect): string {
  if (opts.forUpdate && opts.forShare) {
    throw new Unsupported(
      `scp select: 'forUpdate' and 'forShare' are mutually exclusive row locks — a SELECT locks its ` +
        `rows either EXCLUSIVELY (FOR UPDATE) or SHARED (FOR SHARE), never both. Pick one.`,
    );
  }
  if ((!opts.forUpdate && !opts.forShare) || dialect() === 'sqlite') return '';
  return opts.forUpdate ? ' FOR UPDATE' : ' FOR SHARE';
}

/**
 * What a read that asks for a lock runs before it on SQLite, in a transaction: the table the model writes to loses no row, and
 * the transaction has the one lock for the writes to the database until it ends. `undefined`: nothing runs.
 *
 * A read `from` a query (the QUERY of a model, a `cte`, a subquery) fails: a database takes the lock clause of a statement for
 * the tables the statement itself reads, so that the rows of the query would be left unlocked, without an error. It is told by
 * the first word of `from`.
 */
// @implements CRUD-9
export function lockStatement(opts: RowLockOptions, dialect: () => Dialect, model: LockedModel, from: string, cte?: string): string | undefined {
  if (!opts.forUpdate && !opts.forShare) return undefined;
  const [table] = from.trim().split(/\s/, 1);
  const query = model._resolveQuery() !== null;
  if (table.startsWith('(') || table === cte || (query && table === model.getCTEAlias())) {
    throw new Unsupported(
      `${model.name}: forUpdate and forShare lock the rows of a table, and this read is of a query (a QUERY, a cte or a subquery), whose rows they would leave unlocked. ` +
        'Lock the rows first by a model of the table itself, or write FOR UPDATE in the SQL of the query',
    );
  }
  return dialect() === 'sqlite' ? `DELETE FROM ${query ? table : model.getUpdateTableName()} WHERE 0` : undefined;
}

// @implements CRUD-9
export interface LockedModel {
  readonly name: string;
  _resolveQuery(): unknown;
  getCTEAlias(): string;
  getUpdateTableName(): string;
}

/** SELECT descriptor — mirrors the fields `_buildSelectSQL` reads from `SelectOptions`. */
// @implements MODEL-2, COND-3, QM-1
export interface SelectDesc extends RowLockOptions {
  dialect: Dialect;
  tableName: string;
  /** What is read, when it is more than the table: the table, and what it is joined with. Its params are `joinParams`. */
  from?: string;
  /** SELECT column list (an explicit `options.select`). Empty/absent → falls back to {@link selectColumn}. */
  select?: string;
  /**
   * The model's `SELECT_COLUMN` (v1 `DBModel.SELECT_COLUMN`) — the fallback projection when no explicit
   * `select` is given. v1 derives the SELECT list as `options.select || this.SELECT_COLUMN`
   * (`DBModel._buildSelectSQL`:572), so a subclass that overrides `SELECT_COLUMN` must flow through here
   * rather than being hardcoded to `'*'`. Absent → the base-class default `'*'` (`DBModel.SELECT_COLUMN`).
   */
  selectColumn?: string;
  conditions?: ConditionObject;
  /** The table of the model is joined with others: the columns of a key are written with it. */
  readonly joined?: boolean;
  /** The DECLARED types of the columns `conditions` names — types a MySQL IN-list element (#376). */
  columnTypes?: ColumnTypes;
  /** How the values of `conditions` are written. Default: of `columnTypes`. */
  formatter?: SqlCastFormatter;
  join?: string;
  joinParams?: unknown[];
  cte?: { name: string; sql: string; params: unknown[] };
  group?: string;
  order?: OrderSpec | string;
  limit?: number | BoundCount;
  offset?: number | BoundCount;
  append?: string;
}

/**
 * A compiled SELECT, SPLIT at the end of its WHERE region — a superset of the `makeSQL` bundle every
 * caller already consumes (`sql` = `head + tail`, `params` = `headParams` then `tailParams`).
 *
 * The split exists because a DYNAMIC (SKIP) WHERE has to be spliced at exactly that boundary at RUN time
 * (CLAUDE.md §2), and this function is where the boundary IS: the WHERE clause is appended here and the
 * `GROUP BY` / `ORDER BY` / page / lock / append tail is appended right after it. Handing the two sides
 * over as text is what lets the five leaf transports CONCATENATE instead of re-DISCOVERING the boundary
 * by scanning the finished statement — a scan that cannot tell a nested statement's tail keyword from the
 * outer one's (#198) and cannot count a quoted `?` the way the placeholder render does (#202).
 */
// @implements GEN-15, COND-6
export interface SelectBundle extends MakeSQL {
  /** The statement UP TO the end of its WHERE region — where a dynamic clause joins. */
  readonly head: string;
  /** The params bound by `head`'s placeholders (CTE → JOIN → WHERE). */
  readonly headParams: unknown[];
  /** The statement AFTER the WHERE region (`GROUP BY` / `ORDER BY` / page / lock / append), `''` if none. */
  readonly tail: string;
  /** The params bound by `tail`'s placeholders (a bound `LIMIT ?` then `OFFSET ?`). */
  readonly tailParams: unknown[];
  /**
   * How a clause spliced at `head`'s end JOINS: `'AND'` when the statement already carries a static
   * WHERE (the clause CONTINUES it), `'WHERE'` when it carries none (the clause OPENS one). Decided by
   * the `if (whereClause)` guard below — the ONE place that knows whether this statement has a WHERE.
   */
  readonly lead: 'WHERE' | 'AND';
}

/**
 * Compile a SELECT to a `makeSQL` bundle, byte-identical to `_buildSelectSQL` where its counts are bound.
 * Empty WHERE ⇒ no ` WHERE` (matches the original's `if (whereClause)` guard).
 */
// @implements MODEL-2, COND-3, QM-1, GEN-15
export function compileSelect(desc: SelectDesc): SelectBundle {
  const headParams: unknown[] = [];
  const selectCols = desc.select || (desc.selectColumn ?? '*');

  // Param order (matches SQL order): CTE params → JOIN params → WHERE params.
  if (desc.cte?.params && desc.cte.params.length > 0) append(headParams, desc.cte.params);
  if (desc.joinParams && desc.joinParams.length > 0) append(headParams, desc.joinParams);

  const whereClause = new DBConditions(desc.conditions ?? {}).compile(headParams, desc.formatter ?? formatterFor(desc.dialect, desc.tableName, desc.columnTypes, desc.cte?.name === desc.tableName, desc.joined));

  let head = '';
  if (desc.cte) head = `WITH ${desc.cte.name} AS (${desc.cte.sql}) `;

  head += `SELECT ${selectCols} FROM ${desc.from ?? desc.tableName}`;
  if (desc.join) head += ` ${desc.join}`;
  if (whereClause) head += ` WHERE ${whereClause}`;

  let tail = '';
  if (desc.group) tail += ` GROUP BY ${desc.group}`;

  const orderClause =
    orderToString(desc.order, () => desc.dialect);
  if (orderClause) tail += ` ORDER BY ${orderClause}`;

  // The page tail: a static count is the original's inline literal; a bound one emits `?` and joins
  // the value list HERE, after the WHERE params — the order the `?`s occupy in the finished text.
  const tailParams: unknown[] = [];
  const count = (clause: 'LIMIT' | 'OFFSET', c: number | BoundCount): string => {
    if (!isBoundCount(c)) return pageCountText(clause, c);
    tailParams.push(c.bind);
    return '?';
  };
  if (desc.limit !== undefined) tail += ` LIMIT ${count('LIMIT', desc.limit)}`;
  if (desc.offset !== undefined) tail += ` OFFSET ${count('OFFSET', desc.offset)}`;
  tail += lockTail(desc, () => desc.dialect);
  if (desc.append) tail += ` ${desc.append}`;

  return { sql: head + tail, params: [...headParams, ...tailParams], head, headParams, tail, tailParams, lead: whereClause ? 'AND' : 'WHERE' };
}
