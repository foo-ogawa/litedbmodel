/**
 * litedbmodel v2 SCP — the op-INDEPENDENT leaf IMPLEMENTATION (the TS runtime side).
 *
 * The leaves are DECLARED once in {@link import('./leaf-transport').Db} (`@leaf static`, read by
 * `bc generate --from`). THIS module carries their executable bodies and hands them to a generated
 * module as an object of functions named after the leaves — the boundary injection a `bind(leaves)` /
 * `bindAsync(leaves)` facade expects. Declaration and implementation are separate modules on
 * purpose: a `--from` typecheck of an authored model must pull in the signature only, never the
 * driver stack.
 *
 *   - `query` (a read), `writeSQL` (a write: the number of rows written) and `writeReturning` (a
 *     write: the rows it wrote) build the statement from its parts ({@link statementOf}), bind its params,
 *     and run it through the central {@link import('./exec-context') execute/run seam} (the ONLY driver
 *     contact). They own the transport-level param shaping a list needs — the dialect array
 *     encoding + `?`→`$N` render ({@link prepareSql}) — and the row cap of a capped statement ({@link checkCap}).
 *     The rows are read with the function the generated module gives ({@link ReadRows}).
 *   - `runSQL` — `DBModel.execute`: a raw statement through {@link rawExecute}, the number of its rows.
 *   - `distinct` / `tuples` / {@link attach} — the relation key set, and the in-memory grouping that makes the child
 *     fetch ONE query (N+1-free).
 *   - {@link first} / {@link one} / {@link concat} / {@link batches} / {@link now} / {@link dateText} /
 *     {@link likeText} / {@link pageCount} / {@link jsonText} — the values a statement's result or params are made of.
 *
 * The environment (connection seam + dialect) is captured by the leaf FACTORY, never carried on
 * the IR (C4): {@link leafHandlers} closes over a sync {@link LeafContext} and {@link
 * leafHandlersAsync} over an {@link AsyncLeafContext}.
 *
 * What the statement DOES carry is the NAME of its database (`opts.db`) — a static property of its
 * model, not an environment fact: the factory owns the connection REGISTRY, the statement owns which
 * entry of it it belongs to. The two meet on the {@link StatementIntent} ({@link prepareSql}), which is
 * the only input `connectionFor` routes on.
 */

import type { Value } from 'behavior-contracts/runtime';
import {
  type ExecutionContext,
  type AsyncExecutionContext,
  executeSafe as seamExecuteSafe,
  run as seamRun,
  executeAsync as seamExecuteAsync,
  runAsync as seamRunAsync,
  type RowRecord,
  type StatementIntent,
  PooledAsyncContext,
  transaction as scpTransaction,
  withTransactionSync,
} from './exec-context';
import { withWriter as scpWithWriter } from './connection-routing';
import { isResendableStatement, rawExecute, rawExecuteAsync } from './raw';
import { assertFindHardLimit, assertRelationHardLimit } from './limit-config';
import { checkWriteAllowed, withReadOnly, type TransactionOptions } from './tx-options';
import { castColumns } from './cast';
import type { _CapGuard, _ExecOptions, _KeyRead, _StatementPart, _TransactionOptions, _WrittenKeys, _Pair } from './leaf-transport';
import type { KeyRead, MysqlKeys } from './makesql/mysql-returning';
import { renderPlaceholders, type Dialect } from './makesql/handler';
import { pageCountText } from './makesql/compile-select';
import { ABSENT, assertOneValue, DECIMAL_MARK, encodeJsonArrayParam, encodeJsonDocument, writeScales } from './makesql/json-array';
import { isNumeral } from '../value-types';
import { laidOut } from './makesql/value-lists';
import { childrenOf, distinctKeys, fractionKey, tupleOf, keysToMatch, withEqualKeys, type PairKey } from './grouping';
import { formatLocalDate, formatLocalDateTime, formatUTCDate, jsonIntegerList, pgArrayElements } from '../TypeCast';
import { bitColumns, bitValue, materializeCell, readBits } from './coltype';
import { makeLikeString } from '../DBValues';

/**
 * The environment boundary the leaf factory captures (C4 — never on the IR). `exec` is the SYNC
 * connection/middleware/tx seam (better-sqlite3, run via a generated module's `bind`); `dialect`
 * selects the transport-level param encoding + placeholder render. The native ports carry the SAME facts.
 */
// @implements GEN-8
export interface LeafContext {
  /** The central sync execute/run seam (connection provider + middleware + tx pin). */
  readonly exec: ExecutionContext;
  /** The target SQL dialect (drives array-param encoding + `?`→`$N` render). */
  readonly dialect: Dialect;
}

/**
 * The ASYNC environment boundary (live PG / MySQL, run via a generated module's `bindAsync`). Carries
 * the async execute/run seam ({@link AsyncExecutionContext}) instead of the sync one.
 */
// @implements GEN-8
export interface AsyncLeafContext {
  /** The central async execute/run seam (pooled per-execution connection ownership). */
  readonly execAsync: AsyncExecutionContext;
  /** The target SQL dialect. */
  readonly dialect: Dialect;
}

/** What a generated module says of the rows it reads: the name of their type, and its fields. */
export interface ResultFields {
  readonly model: string;
  readonly columns: readonly (readonly [name: string, type: unknown])[];
}

/** Makes a `T` of each row. `pos` says where each field is in a row, `null` when it is not there. */
export type ReadRows<T> = (rows: readonly (readonly unknown[] | Record<string, unknown>)[], pos: readonly (number | string | null)[]) => T[];

// ── the statement: `sql` + its parts, assembled by the transport at execution time ──────────────

/**
 * The statement a leaf runs: `sql`, then for each part its `lead` and the `sql` of its items that are not
 * skipped, joined with its `join` (nothing when none is left), then its `tail`. The params follow the text:
 * `params`, then for each part the `params` of its remaining items and its `tailParams`. `null` when a
 * `needed` part has no item left — the statement is not run.
 *
 * There is nothing to LOCATE here: the emitter hands over every boundary it put in the statement, so the
 * transport concatenates and never scans. Which items remain is per-CALL, so the FINAL statement can only
 * be determined here, at execution time — which is also why `?`→`$N` is rendered after this
 * ({@link prepareSql}), never at emit time.
 */
// @implements GEN-15
export function statementOf(sql: string, params: readonly unknown[], parts: readonly _StatementPart[] | null | undefined): { sql: string; params: unknown[] } | null {
  if (parts == null) return { sql, params: params as unknown[] };
  let text = sql;
  const bound = [...params];
  for (const part of parts) {
    const kept = part.items.filter((item) => !item.skipped);
    if (kept.length === 0 && part.needed) return null;
    if (kept.length > 0) {
      text += part.lead + kept.map((item) => item.sql).join(part.join);
      for (const item of kept) bound.push(...item.params);
    }
    text += part.tail;
    bound.push(...part.tailParams);
  }
  return { sql: text, params: bound };
}

/** Normalize a driver integer (number|bigint) to bc's `int` value model (BigInt). */
// @implements RAW-2
function toBcInt(v: number | bigint): bigint {
  return typeof v === 'bigint' ? v : BigInt(v);
}

/**
 * Encode a value list for the driver: a bound scalar passes through; an ARRAY element (a key set, or a
 * batch record list, bound as ONE param — `= ANY(?)` / `json_each(?)`, and of MySQL the records, `JSON_TABLE(?)`) binds as the
 * raw array on PostgreSQL and as a single JSON string on MySQL/SQLite (the `makesql` locked model).
 *
 * The JSON encoding is the SHARED one ({@link encodeJsonArrayParam}) — the same encoder the imperative
 * `listFormatter` path uses, so the generated and imperative paths cannot drift on bigint / boolean
 * element handling.
 */
// @implements SQL-2, REL-1-1
function encodeParams(params: readonly unknown[], dialect: Dialect, byHand = false): unknown[] {
  return params.map((p) => {
    if (!Array.isArray(p)) return dialect === 'sqlite' && typeof p === 'boolean' ? Number(p) : p; // SQLite has no boolean
    // PostgreSQL spreads a list in a list into the values of the other rows, so each element is one value. The lists of SQL
    // written by hand (`byHand`) are the writer's.
    if (dialect === 'postgres' && !byHand) for (const element of p) assertOneValue(element);
    return dialect === 'postgres' ? p : encodeJsonArrayParam(dialect, p);
  });
}

/** A statement of the generated code with its lists laid out ({@link laidOut}) and the scales of a batch written ({@link writeScales}). */
// @implements SQL-2, COL-3
function finalOf(sql: string, params: unknown[]): { sql: string; params: unknown[] } {
  const laid = laidOut(sql, params);
  return laid.sql.startsWith(DECIMAL_MARK) ? { sql: writeScales(laid.sql.slice(DECIMAL_MARK.length), laid.params), params: laid.params } : laid;
}

/**
 * Prepare a statement for the seam: render `?`→`$N`, encode params, and
 * carry the ONE {@link StatementIntent} both seams take. The intent picks the CONNECTION
 * ({@link import('./connection-routing').resolvePool}) — a write goes to the WRITER whichever seam it
 * runs on — and carries the `keys` a write on MySQL gives the primary keys of its rows by.
 */
// @implements SQL-1, RW-1, CRUD-4-1
export function prepareSql(p: { sql: string; params: unknown[]; write: boolean; db?: string | null; keys?: MysqlKeys; byHand?: boolean }, dialect: Dialect): { sql: string; bound: unknown[]; intent: StatementIntent } {
  const { sql: text, params } = finalOf(p.sql, p.params);
  const sql = renderPlaceholders(text, dialect);
  const bound = encodeParams(params, dialect, p.byHand);
  // A JSON column is declared a string: its cell is the document's text (`./coltype`).
  const { write, db, keys } = p;
  // A read is sent once more after a connection error when it may be, as a statement of `DBModel` is
  const resend = write ? undefined : isResendableStatement;
  const intent: StatementIntent =
    keys !== undefined ? (db != null ? { write, db, json: 'text', keys } : { write, json: 'text', keys }) : db != null ? { write, db, json: 'text', resend } : { write, json: 'text', resend };
  return { sql, bound, intent };
}

/** A read of `query()`, whose call is `Model.query:…`. */
// @implements RAW-1
const isByHand = (call: string): boolean => call.includes('.query:');

/** What the connection gives the keys of the written rows by: a read has the last part of the write, its WHERE. */
// @implements CRUD-4-1
function keysOf(declared: Value, parts: readonly _StatementPart[] | null | undefined, dialect: Dialect): MysqlKeys | undefined {
  const keys = declared as unknown as _WrittenKeys | null;
  if (keys === null) return undefined;
  const read = (r: _KeyRead | null, last?: _StatementPart): KeyRead | null => {
    if (r === null) return null;
    const statement = statementOf(r.sql, r.params, last === undefined ? null : [last])!;
    const { sql, params } = finalOf(statement.sql, statement.params);
    return { sql, params: encodeParams(params, dialect), tail: r.tail };
  };
  return { ...keys, before: read(keys.before, parts?.[parts.length - 1]), after: read(keys.after), duplicates: read(keys.duplicates) };
}

/**
 * The row cap of a capped statement: a `relation` names the capped relation, `''` is the cap of a `find`
 * (`findHardLimit`). The cap arrives in bc's `int` value model, a BigInt on the TS plane.
 */
// @implements LIMIT-1, GEN-10
function checkCap(rows: readonly unknown[], g: _CapGuard): void {
  if (g.relation === '') assertFindHardLimit(rows, Number(g.limit), g.model ?? undefined);
  else assertRelationHardLimit(rows, { limit: Number(g.limit), model: g.model ?? undefined, relation: g.relation });
}

/** The rows of a statement, checked against its cap and read as its declared types. */
// @implements LIMIT-1, GEN-10, COL-2
function shaped<T>(rows: Record<string, unknown>[], opts: _ExecOptions | null, { model, columns }: ResultFields, read: ReadRows<T>, dialect: Dialect, given = false): T[] {
  if (opts?.guard != null) checkCap(rows, opts.guard);
  if (rows.length === 0) return [];
  if (bitColumns(rows) !== undefined) {
    const as = new Map(columns.map(([name, type]) => { const own = ownOf(type); return [name, own === 'int' || own === 'bool' ? own : isNumberList(own) ? 'list' : undefined] as const; }));
    for (const row of rows) readBits(row, row, (column) => as.get(column));
  }
  for (const [name, type] of columns) {
    const element = ownOf((Object(ownOf(type)) as { readonly list?: unknown }).list);
    if (typeof element !== 'string') continue;
    const text = opts?.cast?.text?.includes(name) === true;
    for (const row of rows) if (row[name] != null) row[name] = listOf(row[name], model, name, dialect, element === 'int').map((x) => elementAs(element, text && typeof x !== 'object' ? String(x) : x, model, name));
  }
  if (opts?.cast != null) castColumns(rows, opts.cast);
  for (const [name, type] of columns) {
    const scalar = ownOf(type);
    if (scalar === 'int' || scalar === 'float' || scalar === 'bool') for (const row of rows) if (row[name] != null) row[name] = declared(row[name], scalar, model, name);
  }
  // A relation of many has no column: it is empty, and `attach` fills it.
  const many = columns.filter(([, type]) => isRowList(type)).map(([name]) => [name, []] as const);
  const none = Object.fromEntries(many);
  const typed = read(many.length === 0 ? rows : rows.map((row) => ({ ...row, ...none })), columns.map(([name]) => (name in rows[0] || name in none ? name : null)));
  if (given) {
    const [names, own] = [Object.keys(rows[0]), columns.filter(([name]) => !(name in none))];
    if (names.length !== own.length || own.some(([name], i) => name !== names[i])) typed.forEach((row, i) => ((row as DriverRow)[DRIVER_ROW] = rows[i]));
  }
  return typed;
}

/** The row of the driver a row of the generated code is of: a model has the columns that are not declared, too. */
// @implements GEN-14
export const DRIVER_ROW = Symbol('litedbmodel.driverRow');
// @implements GEN-14
export interface DriverRow {
  [DRIVER_ROW]?: Record<string, unknown>;
}

/** A type of {@link ResultFields}, without its null. */
function ownOf(type: unknown): unknown {
  return (Object(type) as { readonly nullable?: unknown }).nullable ?? type;
}

/** The list a column holds: one of the driver, or the text of one. What is no list fails. */
// @implements COL-8-1
export function listOf(v: unknown, model: string, field: string, dialect: Dialect, integers = false): readonly unknown[] {
  let list = v;
  if (typeof v === 'string') {
    try {
      list = integers ? jsonIntegerList(v) : JSON.parse(v);
    } catch {
      // No JSON: an array of a type `pg` has no parser for (an enum), or no list.
    }
    if (dialect === 'postgres' && (v === '{}' || (list === v && /^\{.*\}$/s.test(v)))) list = pgArrayElements(v);
  }
  if (!Array.isArray(list)) throw mismatch(model, field, 'list', v);
  return list;
}

/** An element of a list of `type`, as a column of that type is read; the generated code sees to a null. */
// @implements COL-8-1
function elementAs(type: string, v: unknown, model: string, field: string): unknown {
  if (type === 'int' || type === 'bool') return materializeCell(v, type, field);
  if (v === null) return v;
  if (type === 'float') return declared(v, type, model, field);
  if (type !== 'string' || typeof v === 'string') return v;
  if (v instanceof Date) return v.toISOString();
  throw mismatch(model, field, type, v);
}

/**
 * `v`, a value of a column declared a `type`. An integer is a Float too, and a whole number an Int, as are the digits of
 * one (a sum of PostgreSQL and MySQL is a decimal); any other type fails.
 */
// @implements COL-8-1
function declared(v: unknown, type: 'int' | 'float' | 'bool', model: string, field: string): unknown {
  const is = typeof v;
  if (is === { int: 'bigint', float: 'number', bool: 'boolean' }[type]) return v;
  if (type === 'float' && is === 'bigint') return Number(v);
  if (type === 'int' && (Number.isSafeInteger(v) || (is === 'string' && /^-?\d+$/.test(v as string)))) return materializeCell(v, 'int', field);
  if (type !== 'float') {
    const bit = bitValue(v, field);
    if (bit !== v) {
      if (type === 'int') return bit;
      if (bit === 0n || bit === 1n) return bit === 1n;
      throw mismatch(model, field, type, bit);
    }
  }
  throw mismatch(model, field, type, v);
}

/** A value of another type than its column declares, as the generated code has the failure. The message does not hold the value. */
// @implements COL-8-1
export function mismatch(model: string, field: string, type: string, v: unknown): Error {
  const is = typeof v;
  const actualWireType = is === 'bigint' ? 'number' : Array.isArray(v) ? 'array' : is;
  const rawValue = is === 'string' ? (v as string) : JSON.stringify(v, (_key, x: unknown) => (typeof x === 'bigint' ? String(x) : x));
  return Object.assign(new Error(`${model}: ${field}: expected ${type}, got ${actualWireType}`), { code: 'TYPE_MISMATCH', detail: { kind: 'typeMismatch', model, field, expectedType: type, actualWireType, rawValue } });
}

function isNumberList(type: unknown): boolean {
  return /^(?:int|float|bool)$/.test(String(ownOf((Object(type) as { readonly list?: unknown }).list)));
}

function isRowList(type: unknown): boolean {
  const { list } = Object(type) as { readonly list?: unknown };
  return typeof list === 'object' && list !== null && 'model' in list;
}

// ── attach — parents + flat children → each parent with its children ─────

/** Give each parent the children of its key ({@link childrenOf}), as its field: `relation` is `hasMany:posts`. */
// @implements REL-1, REL-2
export function attach<P, C, K>(parents: P[], keys: readonly (K | null)[], children: C[], childKeys: readonly (K | null)[], relation: string, single: boolean): P[] {
  const own = childrenOf(keys, children, childKeys);
  const name = relation.slice(relation.indexOf(':') + 1);
  parents.forEach((parent, i) => ((parent as Record<string, unknown>)[name] = single ? (own[i]?.[0] ?? null) : (own[i] ?? [])));
  return parents;
}

/** Give `parent` its `children`, a list or one, as the field {@link attach} gives. */
// @implements REL-1
export function attachOne<P, C>(parent: P, children: C, relation: string): P {
  (parent as Record<string, unknown>)[relation.slice(relation.indexOf(':') + 1)] = children;
  return parent;
}

// ── the value leaves ──────────────────────────────────────────────────────────

/** The first row, or `null` when there is none. */
// @implements CRUD-1
export function first<T>(rows: T[]): T | null {
  return rows.length > 0 ? rows[0] : null;
}

/** The first row; with none, the `TypeError` reading a field of the row DBModel returns (`undefined`) throws. */
// @implements GEN-4
export function one<T>(rows: T[]): T {
  if (rows.length === 0) throw new TypeError('Cannot read properties of undefined (the statement returned no row)');
  return rows[0];
}

/** `value`, which the model declares to hold no null. `name` is its column (`User.id`). */
// @implements GEN-16
export function present<T>(value: T | null, name: string): T {
  if (value === null) throw Object.assign(new Error(`${name}: expected a value, got null: declare it with '?' where its column can hold NULL`), { code: 'TYPE_MISMATCH' });
  return value;
}

/** The rows of every list, one list after another; ONE list is returned as it is (no copy), none is `[]`. */
// @implements GEN-17
export function concat<T>(lists: T[][]): T[] {
  return lists.length === 1 ? lists[0] : lists.flat();
}

/**
 * `rows` in runs of `size` (`0` ⇒ one run), each split by `by`, a number for each row, in the order they first appear: the
 * first row of each, and its rows. A negative number splits with its neighbours only.
 */
// @implements CRUD-8, COND-6
export function batches<T>(rows: T[], by: readonly (bigint | number)[], size: bigint | number): _Pair<T, T[]>[] {
  const step = Number(size) > 0 ? Number(size) : Math.max(rows.length, 1);
  const out: _Pair<T, T[]>[] = [];
  const at = new Map<bigint | number, T[]>();
  rows.forEach((row, i) => {
    if (i % step === 0 || (by[i] < 0 && by[i] !== by[i - 1])) at.clear();
    const run = at.get(by[i]);
    if (run !== undefined) return void run.push(row);
    const b = [row];
    at.set(by[i], b);
    out.push({ a: row, b });
  });
  return out;
}

/** The current time in UTC, as ISO 8601 text with milliseconds and `Z`. */
// @implements GEN-4-1
export function now(): string {
  return new Date().toISOString();
}

/** `time` (ISO 8601 text) as `localDate` / `utcDate` (`YYYY-MM-DD`) or `localTime` (`YYYY-MM-DD HH:MM:SS.mmm`). */
// @implements GEN-4-1, COL-7
export function dateText(time: string, form: string): string {
  const d = new Date(time);
  if (form === 'localDate') return formatLocalDate(d);
  if (form === 'utcDate') return formatUTCDate(d);
  if (form === 'localTime') return formatLocalDateTime(d);
  throw new Error(`litedbmodel dateText: unknown form ${JSON.stringify(form)}`);
}

/** `text` for a LIKE pattern ({@link makeLikeString}). */
// @implements COND-4
export function likeText(text: string, front: boolean, back: boolean): string {
  return makeLikeString(text, front, back);
}

/** The bytes of a base64 text, in hex. */
// @implements GEN-12-5
export function hexText(base64: string | Uint8Array): string {
  if (typeof base64 !== 'string') return Buffer.from(base64).toString('hex'); // a row of TypeScript has the bytes themselves
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.toString('base64') !== base64) throw new Error('litedbmodel hexText: expected base64 text, got a string of another form');
  return bytes.toString('hex');
}

/** `text`, given for a DECIMAL column, as it is; one that writes no number fails: MySQL and SQLite would take it for another value. */
// @implements COL-4, GEN-11
export function numeral(text: string): string {
  if (!isNumeral(text)) throw new Error('litedbmodel numeral: expected a text that writes a number, got another text');
  return text;
}

/** A number as JavaScript writes it. */
// @implements COND-12, GEN-4
export function numberText(value: number): string {
  return String(value);
}

/** `count`, the value of a `LIMIT` or an `OFFSET`: a negative one fails, as {@link pageCountText} fails it. */
// @implements COND-3
export function pageCount(clause: 'LIMIT' | 'OFFSET', count: bigint): bigint {
  if (count < 0n) pageCountText(clause, Number(count));
  return count;
}

/** `value` as the text of a JSON document, without the fields `omit` names that are null: the generated module made it for this call. */
// @implements GEN-12-3, GEN-12-4
export function jsonText(value: unknown, omit: string): string {
  if (omit !== '') for (const path of omit.split(',')) omitNull(value, path.split('.'), 0);
  return encodeJsonDocument(value);
}

// @implements GEN-12-3, GEN-12-4
function omitNull(value: unknown, path: readonly string[], at: number): void {
  if (Array.isArray(value)) return value.forEach((item) => omitNull(item, path, at));
  if (value === null) return;
  const row = value as Record<string, unknown>;
  if (path[at] === ABSENT) {
    for (const name of ((row[ABSENT] as string | null) ?? '').split(',')) delete row[name];
    delete row[ABSENT];
  } else if (at < path.length - 1) omitNull(row[path[at]] ?? null, path, at + 1);
  else if (row[path[at]] === null) delete row[path[at]];
}

// @implements GEN-8
const valueLeaves = (dialect: Dialect) => ({
  distinct: distinctKeys,
  /** Composite keys as a statement takes them: a JSON list of tuples, which every dialect expands. */
  tuples: (keys: readonly PairKey[]): string => encodeJsonArrayParam(dialect, keys.map(tupleOf)),
  firsts: (keys: readonly PairKey[]): unknown[] => keys.map((key) => key.a),
  seconds: (keys: readonly PairKey[]): unknown[] => keys.map((key) => key.b),
  attach, attachOne, first, one, present, concat, batches, now, dateText, likeText, hexText, numeral, numberText, fractionKey, keysToMatch, withEqualKeys, pageCount, jsonText,
});

/**
 * The `options` record of a `transaction` leaf as the {@link TransactionOptions} of the transaction: only the fields
 * the record sets, so the transaction's own defaults ({@link import('./tx-options').resolveTxOptions}) decide the rest.
 */
// @implements GEN-3, TX-10
export function transactionOptionsOf(declared: Value): TransactionOptions {
  const o = declared as _TransactionOptions | null;
  if (o == null) return {};
  return {
    ...(o.retryOnError != null ? { retryOnError: o.retryOnError } : {}),
    ...(o.retryLimit != null ? { retryLimit: Number(o.retryLimit) } : {}),
    ...(o.retryDuration != null ? { retryDuration: Number(o.retryDuration) } : {}),
    ...(o.rollbackOnly != null ? { rollbackOnly: o.rollbackOnly } : {}),
  };
}

// ── the leaves a generated module's bind()/bindAsync() consumes ──

/**
 * The SYNC leaves for a generated module's `bind(leaves)`, closed over the sync environment. Each is
 * called with its declared arguments in declaration order ({@link import('./leaf-transport').Db}) and
 * returns its value; a failure is thrown. The arguments and values are in behavior-contracts' runtime
 * value model (`Value`), the type the generated `Leaves` / `AsyncLeaves` declare; `declared` is the statement's
 * {@link _ExecOptions} record, or `null` for the plain statement that omits it.
 * `call`, `lead`, `at` and `paramsAt` are the per-kind middleware's constants. This is the ONLY place the
 * leaves are wired to the TS runtime; a generated module never carries an implementation.
 *
 * A read ALWAYS runs in exact-integer mode (better-sqlite3 `safeIntegers`), so an INTEGER column
 * arrives as a `BigInt` — the value bc's `int` scalar declares, on every dialect.
 */
// @implements GEN-8, GEN-3, RW-3
export function leafHandlers(ctx: LeafContext) {
  return {
    ...valueLeaves(ctx.dialect),
    query<T>(sql: string, params: unknown[], _call: string, _lead: string, _at: unknown, _paramsAt: unknown, declared: Value, fields: ResultFields, read: ReadRows<T>): T[] {
      const opts = declared as _ExecOptions | null;
      const stmt = statementOf(sql, params, opts?.parts);
      if (stmt === null) return [];
      const prepared = prepareSql({ ...stmt, write: false, db: opts?.db, byHand: isByHand(_call) }, ctx.dialect);
      return shaped(seamExecuteSafe(ctx.exec, prepared.sql, prepared.bound, prepared.intent), opts, fields, read, ctx.dialect);
    },
    writeSQL(sql: string, params: unknown[], _call: string, _lead: string, _at: unknown, _paramsAt: unknown, declared: Value): bigint {
      checkWriteAllowed(ctx.exec, 'WRITE');
      const opts = declared as _ExecOptions | null;
      const stmt = statementOf(sql, params, opts?.parts);
      if (stmt === null) return 0n;
      const prepared = prepareSql({ ...stmt, write: true, db: opts?.db }, ctx.dialect);
      return toBcInt(seamRun(ctx.exec, prepared.sql, prepared.bound, prepared.intent).changes);
    },
    writeReturning<T>(sql: string, params: unknown[], keys: Value, _call: string, _lead: string, _at: unknown, _paramsAt: unknown, declared: Value, fields: ResultFields, read: ReadRows<T>): T[] {
      checkWriteAllowed(ctx.exec, 'WRITE');
      const opts = declared as _ExecOptions | null;
      const stmt = statementOf(sql, params, opts?.parts);
      if (stmt === null) return [];
      const prepared = prepareSql({ ...stmt, write: true, db: opts?.db, keys: keysOf(keys, opts?.parts, ctx.dialect) }, ctx.dialect);
      return shaped(seamExecuteSafe(ctx.exec, prepared.sql, prepared.bound, prepared.intent), opts, fields, read, ctx.dialect);
    },
    writable(_call: string, _db: string | null): bigint {
      checkWriteAllowed(ctx.exec, 'WRITE');
      return 0n;
    },
    takeLock(sql: string, db: string | null): bigint {
      if (!ctx.exec.inTransaction()) return 0n;
      const prepared = prepareSql({ sql, params: [], write: true, db }, ctx.dialect);
      return toBcInt(seamRun(ctx.exec, prepared.sql, prepared.bound, prepared.intent).changes);
    },
    runSQL(sql: string, params: unknown[], db: string | null): bigint {
      const prepared = prepareSql({ sql, params, write: true, db, byHand: true }, ctx.dialect);
      return toBcInt(rawExecute(ctx.exec, prepared.sql, prepared.bound, { db }).rowCount ?? 0);
    },
    // The sync plane is one in-process connection: the transaction is its BEGIN…COMMIT (ROLLBACK with
    // `rollbackOnly`), joined when one is already open; `bind` hands `transactionAsync` the same sync body.
    transaction: syncTransaction,
    transactionAsync: syncTransaction,
    withWriter: withReadOnly,
    withWriterAsync: withReadOnly,
  };

  function syncTransaction<T>(body: () => T, _db: string | null, declared: Value): T {
    if (ctx.exec.inTransaction()) return body();
    const rollbackOnly = transactionOptionsOf(declared).rollbackOnly === true;
    return withTransactionSync(ctx.exec, () => ({ commit: !rollbackOnly, value: body() }), ctx.dialect);
  }
}

/**
 * The ASYNC leaves for a generated module's `bindAsync(leaves)` (live PG / MySQL). Only the statement
 * leaves differ — the twins of {@link leafHandlers}' over the async seam; the value leaves are the SAME
 * implementations, returned as values (`bindAsync` does not await a value).
 */
// @implements GEN-8, GEN-3, RW-3
export function leafHandlersAsync(ctx: AsyncLeafContext) {
  return {
    ...valueLeaves(ctx.dialect),
    /**
     * With a `record`, each row is what it makes of it, in the place of what `read` does. With `given`, `read` has the rows it
     * makes, and a row with other columns than the declared ones has {@link DRIVER_ROW}.
     */
    async query<T>(sql: string, params: unknown[], _call: string, _lead: string, _at: unknown, _paramsAt: unknown, declared: Value, fields: ResultFields, read: ReadRows<T>, record?: RowRecord, given?: RowRecord): Promise<T[]> {
      const opts = declared as _ExecOptions | null;
      const stmt = statementOf(sql, params, opts?.parts);
      if (stmt === null) return [];
      const prepared = prepareSql({ ...stmt, write: false, db: opts?.db, byHand: isByHand(_call) }, ctx.dialect);
      if (record === undefined) return shaped(await seamExecuteAsync(ctx.execAsync, prepared.sql, prepared.bound, given === undefined ? prepared.intent : { ...prepared.intent, record: given }), opts, fields, read, ctx.dialect, given !== undefined);
      const made = await seamExecuteAsync(ctx.execAsync, prepared.sql, prepared.bound, { ...prepared.intent, record });
      if (opts?.guard != null) checkCap(made, opts.guard);
      return made as T[];
    },
    async writeSQL(sql: string, params: unknown[], _call: string, _lead: string, _at: unknown, _paramsAt: unknown, declared: Value): Promise<bigint> {
      checkWriteAllowed(ctx.execAsync, 'WRITE');
      const opts = declared as _ExecOptions | null;
      const stmt = statementOf(sql, params, opts?.parts);
      if (stmt === null) return 0n;
      const prepared = prepareSql({ ...stmt, write: true, db: opts?.db }, ctx.dialect);
      return toBcInt((await seamRunAsync(ctx.execAsync, prepared.sql, prepared.bound, prepared.intent)).changes);
    },
    async writeReturning<T>(sql: string, params: unknown[], keys: Value, _call: string, _lead: string, _at: unknown, _paramsAt: unknown, declared: Value, fields: ResultFields, read: ReadRows<T>): Promise<T[]> {
      checkWriteAllowed(ctx.execAsync, 'WRITE');
      const opts = declared as _ExecOptions | null;
      const stmt = statementOf(sql, params, opts?.parts);
      if (stmt === null) return [];
      const prepared = prepareSql({ ...stmt, write: true, db: opts?.db, keys: keysOf(keys, opts?.parts, ctx.dialect) }, ctx.dialect);
      return shaped(await seamExecuteAsync(ctx.execAsync, prepared.sql, prepared.bound, prepared.intent), opts, fields, read, ctx.dialect);
    },
    writable(_call: string, _db: string | null): bigint {
      checkWriteAllowed(ctx.execAsync, 'WRITE');
      return 0n;
    },
    async takeLock(sql: string, db: string | null): Promise<bigint> {
      if (!ctx.execAsync.inTransaction()) return 0n;
      const prepared = prepareSql({ sql, params: [], write: true, db }, ctx.dialect);
      return toBcInt((await seamRunAsync(ctx.execAsync, prepared.sql, prepared.bound, prepared.intent)).changes);
    },
    async runSQL(sql: string, params: unknown[], db: string | null): Promise<bigint> {
      const prepared = prepareSql({ sql, params, write: true, db, byHand: true }, ctx.dialect);
      return toBcInt((await rawExecuteAsync(ctx.execAsync, prepared.sql, prepared.bound, { db })).rowCount ?? 0);
    },
    // `DBModel.transaction` / `DBModel.withWriter` on the SCP route, on the context these leaves run on: the
    // transaction pins its connection for the statements of `body` that go through this context.
    transaction: asyncTransaction,
    transactionAsync: asyncTransaction,
    withWriter: asyncWriter,
    withWriterAsync: asyncWriter,
  };

  function asyncWriter<T>(body: () => Promise<T>, db: string | null): Promise<T> {
    return ctx.execAsync instanceof PooledAsyncContext ? ctx.execAsync.withWriter(body, db ?? undefined) : scpWithWriter(body);
  }

  function asyncTransaction<T>(body: () => Promise<T>, db: string | null, declared: Value): Promise<T> {
    if (!(ctx.execAsync instanceof PooledAsyncContext)) {
      throw new Error('litedbmodel transaction leaf: the context is not a pooled context (buildContextFromConfig / PooledAsyncContext)');
    }
    return scpTransaction(ctx.execAsync, body, transactionOptionsOf(declared), ctx.dialect, undefined, db ?? undefined);
  }
}
