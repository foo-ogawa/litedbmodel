/**
 * litedbmodel v2 SCP — the write descriptor → makeSQL statement compiler ({@link compileWriteNode}), read by the
 * emitter of `bc generate`. Every statement's SQL is COMPLETE tuned text (byte-identical to what the v1 write path
 * sends — `INSERT … ON CONFLICT DO NOTHING`, `UPDATE … SET c = ?`, `DELETE FROM … WHERE …`).
 *
 * A statement op is exactly a `makeSQL` template: `{ sql, params }` where `sql` carries `?`
 * placeholders and `params` are the values that fill them.
 */

import type { MakeSQL } from './makesql';
import { mysqlJsonRead } from './json-array';
import { sqliteInsertJson, mysqlInsertJson, sqliteUpdateManyJson, mysqlUpdateManyJson } from './json-batch';
import { PG_BASE64, postgresSqlBuilder } from '../../drivers/PostgresSqlBuilder';
import { castsWrittenValue } from '../../drivers/pg-array-param';
import { takeScope, type ScopeFragment } from '../../drivers/types';
import { columnList, textOf, type ListItem, type StatementList, type StatementShape } from '../../drivers/statement-shape';
import { arrayElementType, declaredColumnTypes, pgElementType, type ColumnTypeResolver } from '../coltype';
import type { ColumnTypes } from './json-array';
import type { Dialect as MakeSQLDialect } from './handler';
import { compileWhere, formatterFor } from './compile';
import { insertKeys, whereKeys, withWhere, type KeysOf, type PrimaryKey } from './mysql-returning';
import { mysqlIgnore } from '../../drivers/MysqlHelper';
import { isOwnKey, type ConditionObject } from '../../DBConditions';
import { Unsupported } from '../unsupported';
import { DBToken, isDefault } from '../../DBValues';

// ── a statement's bound parameter ───────────────────────────────────────────────

/** One bound parameter of a statement. */
// @implements CRUD-8
export type TxParam = unknown;

/**
 * The compiled op of a write statement — a `makeSQL` template. `sql` is the COMPLETE tuned SQL text (byte-parity with
 * the v1 write path) with `?` placeholders. This is the makeSQL re-expression of the reduced `CompiledOperation` for
 * the write path (no fragment tree, no `{where}` splice — the WHERE text is already complete).
 */
// @implements CRUD-8, CRUD-4-1
export interface TxOp {
  /** Complete tuned SQL text (`?` placeholders). */
  readonly sql: string;
  /** The bound values, one per `?`. */
  readonly params: readonly TxParam[];
  /** The statement taken apart at its lists: a write that takes no batch of an UPDATE. */
  readonly shape?: StatementShape;
  /** On MySQL, which has no RETURNING, how the keys of a write's rows are known: the statement has no RETURNING. */
  readonly keys?: KeysOf;
}

// @implements GEN-2
type WriteComponent = 'Insert' | 'Update' | 'Delete' | 'Select';
// @implements GEN-2
interface WriteNodeLike {
  readonly id?: string;
  readonly component: WriteComponent;
  readonly ports: Record<string, unknown>;
}

/**
 * The model's default filter as a WHERE fragment (`scope` port, {@link ScopeFragment}), set by the lowering on every
 * write that addresses existing rows. The write compilers AND it after the statement's own predicate.
 */
// @implements MODEL-3
function scopePort(ports: Record<string, unknown>): ScopeFragment | undefined {
  const v = ports.scope;
  if (v === undefined) return undefined;
  if (typeof v !== 'function') throw new Error(`compileWriteNode: port 'scope' must be the default-filter fragment builder`);
  return v as ScopeFragment;
}

/**
 * The scope a batch builder applies, recorded: the builder calls it with its own table alias, and the
 * caller binds the recorded fragment's values after the builder's own `?`s.
 */
// @implements MODEL-3
function recordedScope(ports: Record<string, unknown>): { scope?: ScopeFragment; taken: () => unknown[] } {
  const scope = scopePort(ports);
  if (scope === undefined) return { taken: () => [] };
  let fragment: { sql: string; params: unknown[] } | undefined;
  return { scope: (qualifier) => (fragment = scope(qualifier)), taken: () => fragment?.params ?? [] };
}

// @implements GEN-2
function stringPort(ports: Record<string, unknown>, name: string): string | undefined {
  const v = ports[name];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new Error(`compileWriteNode: port '${name}' must be a literal string in the IR (got ${JSON.stringify(v)})`);
  return v;
}

/** `<prefix>.<field>` ports → an ordered `Record<field, ExprNode>` (declaration order). */
// @implements GEN-2
function collectFamily(ports: Record<string, unknown>, prefix: string): Record<string, TxParam> {
  const out: Record<string, TxParam> = {};
  for (const k of Object.keys(ports)) {
    if (k.startsWith(`${prefix}.`)) out[k.slice(prefix.length + 1)] = ports[k];
  }
  return out;
}

/**
 * Collect the `sqlCast.<field>` port family → `Map<column, sqlCastType>` (the PG per-column cast
 * types, e.g. `jsonb`/`uuid`/`int[]`). This mirrors the `sqlCastMap` v1 `DBModel._insert`/`_update`
 * read from the column metadata (`getSqlCastMap`) to emit `?::<sqlCast>` on Postgres. A write node
 * that declares no cast ports yields an empty map (no cast columns — the common case).
 */
// @implements GEN-2
function collectSqlCast(ports: Record<string, unknown>): Map<string, string> {
  const map = new Map<string, string>();
  for (const k of Object.keys(ports)) {
    if (!k.startsWith('sqlCast.')) continue;
    const v = ports[k];
    if (typeof v !== 'string') {
      throw new Error(`compileWriteNode: port '${k}' (a sqlCast type) must be a literal string in the IR (got ${JSON.stringify(v)})`);
    }
    map.set(k.slice('sqlCast.'.length), v);
  }
  return map;
}

/**
 * The placeholder text for one written column's value, applying the v1 PER-COLUMN cast on Postgres.
 * Byte-identical to v1 `DBModel._insert` (`src/drivers/PostgresSqlBuilder.ts:289-296`) and `_update`
 * (`src/DBModel.ts:1058-1063`): a PG cast column emits `?::<sqlCast>` via the SAME dialect cast
 * formatter (`formatterFor('postgres')`), SKIPPING `timestamp`/`date` (the pg driver serializes Date
 * objects itself — an explicit cast interferes). MySQL/SQLite emit a bare `?` (v1's dialect-aware
 * `SqlCastFormatter` is identity there — the .rs `::type` leak is NOT reproduced). The tx-write path
 * targets a single dialect at compile, so the cast is resolved here, not deferred.
 */
// @implements GEN-2, COL-6
function castPlaceholder(dialect: MakeSQLDialect, sqlCastMap: Map<string, string>, column: string): string {
  const sqlCast = sqlCastMap.get(column);
  if (dialect !== 'postgres' || !castsWrittenValue(sqlCast)) return '?';
  return formatterFor('postgres')('?', sqlCast);
}

/**
 * The WHERE of a write: its own conditions, then the model's default filter as one group (its constants bound last).
 * The text is `DBConditions`', as every read's.
 */
// @implements MODEL-3, SQL-2, COND-1
function whereOf(ports: Record<string, unknown>, dialect: MakeSQLDialect, table: string, resolve: ColumnTypeResolver | undefined, declared: ColumnTypes): { sql: string; params: TxParam[] } {
  if (ports.where === undefined) throw new Error("compileWriteNode: an Update or a Delete needs a 'where' port");
  const conditions = ports.where as ConditionObject;
  // A list bound as one param on MySQL takes the type of its column (#376).
  const listed = Object.keys(conditions).filter((c) => Array.isArray(conditions[c]) && /^\w+$/.test(c) && !isOwnKey(c));
  const own = compileWhere(conditions, dialect, { ...declared, ...(resolve === undefined ? {} : declaredColumnTypes(resolve, table, listed)) }, table);
  const scoped: unknown[] = [];
  const filter = takeScope(scopePort(ports), scoped);
  return { sql: [own.sql, filter].filter((s) => s !== '').join(' AND '), params: [...own.params, ...scoped] as TxParam[] };
}

/** An op, from its parts. */
// @implements GEN-4, GEN-15
function opOf(shape: StatementShape): TxOp {
  const { sql, params } = textOf(shape);
  return { sql, params: params as TxParam[], shape };
}

/** The WHERE of a statement as its last list: its conditions are one item, and more may join them. */
// @implements GEN-15, COND-6
function whereList(where: { sql: string; params: TxParam[] }, tail: string): StatementList {
  return { lead: ' WHERE ', join: ' AND ', items: where.sql === '' ? [] : [where], tail };
}

/** The columns of a batch that are bytes. A record has them as a text, which the statement decodes. */
// @implements GEN-12-5
function bytesOf(ports: Record<string, unknown>): string[] {
  return stringPort(ports, 'bytes')?.split(',').filter((c) => c !== '') ?? [];
}

/** One written value: its SQL, with what it binds. A token (`DBModel.now`, …) writes its own. */
// @implements GEN-4, COND-8
function writtenValue(dialect: MakeSQLDialect, sqlCastMap: Map<string, string>, column: string, value: TxParam): ListItem {
  if (!(value instanceof DBToken)) return { sql: castPlaceholder(dialect, sqlCastMap, column), params: [value], column };
  const params: unknown[] = [];
  return { sql: value.compile(params, undefined, formatterFor(dialect)), params, column };
}

/** The RETURNING column names (`['id','author_id']`), or `[]` when the op has no RETURNING clause. */
// @implements CRUD-2
function returningColumns(ports: Record<string, unknown>): string[] {
  const r = stringPort(ports, 'returning');
  return r === undefined ? [] : r.split(',').map((c) => c.trim()).filter((c) => c.length > 0);
}

// @implements CRUD-2
function returningTail(ports: Record<string, unknown>, dialect: MakeSQLDialect): string {
  const r = stringPort(ports, 'returning');
  return r === undefined || dialect === 'mysql' ? '' : ` RETURNING ${r}`;
}

/** The primary key a MySQL write returns; it can return no other column. */
// @implements CRUD-4-1
function mysqlReturned(ports: Record<string, unknown>, dialect: MakeSQLDialect): PrimaryKey | undefined {
  if (dialect !== 'mysql' || stringPort(ports, 'returning') === undefined) return undefined;
  const pk = pkPort(ports);
  if (pk === undefined || returningColumns(ports).join() !== pk.columns.join()) throw new Error('compileWriteNode: a write on MySQL returns the primary key');
  return pk;
}

/** The answer of an Insert node on MySQL. */
// @implements CRUD-4-1
function insertedKeys(ports: Record<string, unknown>, table: string, pk: PrimaryKey, columns: readonly string[], resolve: ColumnTypeResolver | undefined, uncast: ReadonlySet<string>, values: { one: readonly ListItem[] } | { many: unknown }): KeysOf {
  const conflict = stringPort(ports, 'onConflict')?.split(',').map((c) => c.trim());
  const ignore = stringPort(ports, 'onConflictAction') === 'ignore';
  const types = resolve === undefined ? {} : declaredColumnTypes(resolve, table, [...new Set([...pk.columns, ...(conflict ?? [])])]);
  const read = resolve === undefined || !ignore ? {} : declaredColumnTypes(resolve, table, [...columns]);
  return insertKeys({ table, pk, columns, types, uncast, ...(conflict === undefined ? {} : { conflict }), ignore, reads: Object.fromEntries(columns.flatMap((c) => (read[c] === undefined ? [] : [[c, mysqlJsonRead(read[c])]]))), ...values });
}

/**
 * The upsert `ON CONFLICT` / `ON DUPLICATE KEY` tail of an `Insert`, from the `onConflict` (the
 * conflict-target column list) + `onConflictAction` (`'update'` default / `'ignore'`) + `onConflictUpdate` (the
 * columns to update; absent ⇒ every inserted one) ports. Absent
 * `onConflict` ⇒ a plain INSERT (no tail). Per-dialect verbs, byte-matching the JSON-batch upsert
 * form (`sqliteInsertJson`): pg/sqlite `ON CONFLICT (k) DO UPDATE SET c = excluded.c` / `DO NOTHING`;
 * mysql `ON DUPLICATE KEY UPDATE c = VALUES(c)` (mysql ignores the target list). The DO-UPDATE sets
 * every inserted column to its excluded value (`onConflictUpdate:'all'` — the v1 builder fallback);
 * setting the key column to itself is a harmless no-op.
 */
/** Map the `onConflict`/`onConflictAction` ports to the {@link JsonInsertOptions} upsert fields (the
 * batch json_each builder's own shape) — so a batch UPSERT (upsertMany) reuses the SAME conflict verbs
 * as the single upsert (E2). Absent `onConflict` ⇒ a plain batch INSERT. */
// @implements CRUD-5
function onConflictJsonOpts(ports: Record<string, unknown>): { onConflict?: string[]; onConflictUpdate?: 'all' | string[]; onConflictIgnore?: boolean } {
  const conflict = stringPort(ports, 'onConflict');
  if (conflict === undefined) return {};
  const onConflict = conflict.split(',').map((c) => c.trim()).filter((c) => c.length > 0);
  const action = stringPort(ports, 'onConflictAction') ?? 'update';
  return action === 'ignore' ? { onConflict, onConflictIgnore: true } : { onConflict, onConflictUpdate: conflictUpdate(ports) ?? 'all' };
}

/** The columns an upsert updates, when it names them. */
// @implements CRUD-5
function conflictUpdate(ports: Record<string, unknown>): string[] | undefined {
  return stringPort(ports, 'onConflictUpdate')?.split(',').map((c) => c.trim()).filter((c) => c.length > 0);
}

// @implements CRUD-5, CRUD-5-1
function onConflictLists(dialect: MakeSQLDialect, ports: Record<string, unknown>, cols: readonly string[], tail: string): StatementList[] {
  const text = (t: string): StatementList => ({ lead: '', join: '', items: [], tail: t + tail });
  const conflict = stringPort(ports, 'onConflict');
  if (conflict === undefined) return [text('')];
  const action = stringPort(ports, 'onConflictAction') ?? 'update';
  const conflictCols = conflict.split(',').map((c) => c.trim()).filter((c) => c.length > 0);
  if (action === 'ignore') {
    if (dialect !== 'mysql') return [text(` ON CONFLICT (${conflictCols.join(', ')}) DO NOTHING`)];
    // Whether MySQL wrote the row is told by the failure of a plain INSERT.
    return [text(stringPort(ports, 'returning') === undefined ? mysqlIgnore(stringPort(ports, 'table')!, conflictCols) : '')];
  }
  const [lead, assign] = dialect === 'mysql'
    ? [' ON DUPLICATE KEY UPDATE ', (c: string) => `${c} = VALUES(${c})`]
    : [` ON CONFLICT (${conflictCols.join(', ')}) DO UPDATE SET `, (c: string) => `${c} = excluded.${c}`];
  const named = conflictUpdate(ports);
  // A column named by the call is updated in every call; `all` is the columns the call inserts.
  return [named === undefined ? { ...columnList(cols, assign, tail), lead } : { lead, join: ', ', items: named.map((c) => ({ sql: assign(c) })), tail }];
}

/**
 * Compile a PG BATCH Insert/Update to its byte-identical v1 UNNEST form for the NATIVE codegen path,
 * by driving the ORIGINAL `postgresSqlBuilder` (never a re-roll) with the columns' declared types
 * (so the emitted `?::<pgType>[]` casts come from the schema SoT). Each `?` binds a per-column
 * {@link BatchArrayMarker} — the PG (v1) twin of the sqlite/mysql (v2) `{__batchRows}` JSON marker:
 * `refs[i]` is the WHOLE array for column `columns[i]`. codegen types the SAME array-input head off
 * both markers (one shared path); the per-driver seam binds each PG marker as a `<elem>[]` array.
 * Length-independent (the UNNEST text depends only on columns + types + onConflict/returning), so
 * FIXED and bakeable.
 */
// @implements SQL-2, CRUD-8
function pgBatchArrayParams(cols: string[], refFor: (c: string) => TxParam, dialect: MakeSQLDialect): TxParam[] {
  return cols.map((c) => ({ __batchArray: { column: c, ref: refFor(c), dialect } }) as unknown as TxParam);
}

/** The records MySQL and SQLite read a batch by, which are not known here: that a column is bytes is. */
// @implements GEN-12-5
function bytesRecords(ports: Record<string, unknown>): Record<string, unknown>[] {
  const bytes = bytesOf(ports);
  return bytes.length === 0 ? [] : [Object.fromEntries(bytes.map((c) => [c, new Uint8Array()]))];
}

/** A stand-in for one record of a batch: the text depends on the columns and their types alone. */
// @implements SQL-2
function batchRecord(columns: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(columns.map((c) => [c, '']));
}

/**
 * The PG element type of each batch column, from its declared type. A `key` is compared with its column; the values of a
 * `written` CHAR are passed as `text`, since a VARCHAR or TEXT column loses the trailing spaces of a `bpchar`. An array
 * column has the type `DBModel` gives the builder, which takes its values as JSON texts.
 */
// @implements SQL-2
function pgElementTypes(table: string, key: readonly string[], written: readonly string[], resolve: ColumnTypeResolver): Map<string, string> {
  const type = (c: string): string => {
    const declared = resolve(table, c);
    const element = arrayElementType(declared);
    return element === null ? pgElementType(declared) : `${element.toLowerCase()}[]`;
  };
  return new Map([
    ...written.map((c): [string, string] => [c, type(c) === 'bpchar' ? 'text' : type(c)]),
    ...key.map((c): [string, string] => [c, type(c)]),
  ]);
}

// @implements SQL-2, CRUD-8, CRUD-5
function pgBatchInsert(table: string, sorted: string[], values: Record<string, TxParam>, ports: Record<string, unknown>, resolve: ColumnTypeResolver, dialect: MakeSQLDialect, made: ReadonlyMap<string, ListItem>): TxOp {
  const records = [batchRecord(sorted), batchRecord(sorted)]; // 2 rows ⇒ UNNEST branch (records.length > 1)
  const { shape } = postgresSqlBuilder.buildInsert({
    tableName: table, columns: sorted, records, rawRecords: records, sqlCastMap: new Map([...pgElementTypes(table, [], sorted, resolve), ...bytesOf(ports).map((c): [string, string] => [c, PG_BASE64])]), made,
    ...onConflictJsonOpts(ports),
    ...(stringPort(ports, 'returning') !== undefined ? { returning: stringPort(ports, 'returning') } : {}),
  });
  // The third list is of the UNNEST arrays: each takes the whole array of its column.
  const arrays = shape!.lists[2];
  const bound = { ...arrays, items: arrays.items.map((i) => ({ ...i, params: pgBatchArrayParams([i.column!], (c) => values[c], dialect) })) };
  return opOf({ ...shape!, lists: shape!.lists.map((l) => (l === arrays ? bound : l)) });
}

// @implements SQL-2, CRUD-6, COND-6, MODEL-3
function pgBatchUpdate(table: string, keyCols: string[], updateCols: string[], key: Record<string, TxParam>, set: Record<string, TxParam>, ports: Record<string, unknown>, resolve: ColumnTypeResolver, dialect: MakeSQLDialect, skipped: { skip: Record<string, TxParam>; skipCols: string[]; skipMap?: Map<number, Set<string>> }): TxOp {
  const allCols = [...keyCols, ...updateCols];
  // A column every record writes by one SQL has no array.
  const made = updateCols.filter((c) => set[c] instanceof DBToken);
  const record = { ...batchRecord(allCols), ...Object.fromEntries(made.map((c) => [c, set[c]])) };
  const records = [record, record];
  // The pg batch UPDATE aliases the table `AS t` and the value source `AS v(keyCols…)`, so a BARE
  // RETURNING column that is also a key column (in `v`) is ambiguous. v1's `DBModel.updateMany`
  // qualifies RETURNING with the `t` alias via `buildReturning(table, cols, 't')` — reuse the SAME
  // builder so the qualified RETURNING is byte-identical to v1 (never a hand-roll).
  const returningPort = stringPort(ports, 'returning');
  const returning = returningPort === undefined
    ? undefined
    : postgresSqlBuilder.buildReturning(table, returningPort.split(',').map((c) => c.trim()).filter((c) => c.length > 0), 't');
  const scope = recordedScope(ports);
  const built = postgresSqlBuilder.buildUpdateMany({
    tableName: table, keyColumns: keyCols, updateColumns: updateCols, records, rawRecords: records, sqlCastMap: new Map([...pgElementTypes(table, keyCols, updateCols, resolve), ...bytesOf(ports).map((c): [string, string] => [c, PG_BASE64])]),
    ...(skipped.skipMap === undefined ? {} : { skipMap: skipped.skipMap }),
    ...(returning !== undefined ? { returning } : {}),
    ...(scope.scope !== undefined ? { scope: scope.scope } : {}),
  });
  // One array param per UNNEST column in [keyCols…, updateCols…] order (matches buildUpdateMany), then the
  // default filter's constants (the builder puts its fragment LAST in the WHERE).
  const refFor = (c: string): TxParam => (keyCols.includes(c) ? key[c] : set[c]);
  const flags = skipped.skipCols.map((c) => ({ __batchArray: { column: `_skip_${c}`, ref: skipped.skip[c], dialect } }) as unknown as TxParam);
  return { sql: built.sql, params: [...made.flatMap((c) => writtenValue(dialect, new Map(), c, set[c]).params as TxParam[]), ...pgBatchArrayParams(allCols.filter((c) => !made.includes(c)), refFor, dialect), ...flags, ...(scope.taken() as TxParam[])] };
}

/**
 * The primary key a write returns on MySQL: `pk` is a comma-separated column list (`'doc_id'` / `'order_id,line_no'`), and
 * `autoInc` names the AUTO_INCREMENT column, absent for a key the caller gives.
 */
// @implements CRUD-4-1, COL-5
export function pkPort(ports: Record<string, unknown>): { columns: readonly string[]; autoInc: string | null } | undefined {
  const pk = stringPort(ports, 'pk');
  if (pk === undefined) return undefined;
  const columns = pk.split(',').map((c) => c.trim()).filter((c) => c.length > 0);
  if (columns.length === 0) return undefined;
  const ai = stringPort(ports, 'autoInc');
  return { columns, autoInc: ai ?? null };
}

/**
 * Compile ONE authored catalog write node (`Insert`/`Update`/`Delete`) into a makeSQL {@link TxOp}
 * — complete tuned SQL text + params. This is the makeSQL re-expression of
 * the reduced bridge's `compileNode` for the write path (the base writes). INSERT columns
 * are CANONICAL (alphabetical) sorted — the v2 write-path SSoT (matches `DBModel._insert`).
 */
// @implements CRUD-4-1, GEN-2
export function compileWriteNode(node: WriteNodeLike, dialect: MakeSQLDialect = 'sqlite', resolveColumnType?: ColumnTypeResolver, uncast: ReadonlySet<string> = new Set(), declared: ColumnTypes = {}): TxOp {
  const returned = mysqlReturned(node.ports, dialect);
  const { component, ports } = node;
  const table = stringPort(ports, 'table');
  if (table === undefined) throw new Error(`compileWriteNode: ${component} node requires a literal 'table' port`);
  // Per-column PG cast types (`sqlCast.<field>` ports) — drive the v1 `?::<sqlCast>` on Postgres.
  const sqlCastMap = collectSqlCast(ports);

  switch (component) {
    case 'Insert': {
      const given = Object.entries(collectFamily(ports, 'values'));
      const some = given.filter(([, v]) => !isDefault(v));
      if (dialect === 'sqlite' && some.length === 0 && given.length > 0) throw new Unsupported(`every value is dbImmediate('DEFAULT'), for which SQLite has no word: give one column a value`);
      const values = Object.fromEntries(some.length === 0 ? given : some); // a statement names one column at least
      const cols = Object.keys(values);
      if (cols.length === 0) throw new Error(`compileWriteNode: Insert requires at least one 'values.<field>' port`);
      const sorted = [...cols].sort();
      // E3 (#118) BATCH insert (createMany / upsertMany): a `batch:'true'` marker means each
      // `values.<col>` port is that column of all the records, which ride as the ONE JSON param (the text
      // tells the columns, not the values). Reuse the EXISTING json_each batch f_sql (its
      // text depends only on the columns + onConflict/returning — value-length-independent, so FIXED
      // and bakeable); the ONE JSON `?` binds a `{__batchRows}` marker the codegen builds from
      // the parallel arrays at execute time. One statement for N records.
      if (stringPort(ports, 'batch') === 'true') {
        const made = new Map(sorted.filter((c) => values[c] instanceof DBToken).map((c) => [c, writtenValue(dialect, sqlCastMap, c, values[c])]));
        const listed = sorted.filter((c) => !made.has(c));
        if (dialect === 'postgres') {
          if (resolveColumnType === undefined) throw new Error(`compileWriteNode: batch insert on postgres needs the column-type resolver (schema SoT) to derive the UNNEST element casts.`);
          return pgBatchInsert(table, sorted, values, ports, resolveColumnType, dialect, made);
        }
        const shapeOpts = { tableName: table, columns: sorted, made, records: bytesRecords(ports), ...onConflictJsonOpts(ports), ...(stringPort(ports, 'returning') !== undefined ? { returning: stringPort(ports, 'returning') } : {}) };
        // No records exist at compile, so MySQL reads each column as the schema declares it.
        const columnTypes = dialect === 'mysql' && resolveColumnType !== undefined ? declaredColumnTypes(resolveColumnType, table, sorted) : undefined;
        const { shape } = dialect === 'mysql' ? mysqlInsertJson({ ...shapeOpts, columnTypes }) : sqliteInsertJson(shapeOpts);
        // The ONE json param = a deferred marker carrying the columns + their parallel array refs.
        const marker = { __batchRows: { columns: listed, refs: listed.map((c) => values[c]), dialect } };
        const keys = returned && insertedKeys(ports, table, returned, listed, resolveColumnType, uncast, { many: marker });
        // The one `?` is the JSON of the rows.
        const lists = shape.lists.map((l) => (l.tailParams?.length ? { ...l, tailParams: [marker] } : l));
        return { ...opOf({ ...shape, lists }), ...(keys && { keys }) };
      }
      const written = sorted.map((c) => writtenValue(dialect, sqlCastMap, c, values[c]));
      // v1 `DBModel._insert` emits `?::<sqlCast>` PER COLUMN on Postgres (skipping timestamp/date);
      // the placeholder list is thus per-column, NOT a uniform `?` join (the latent H1 divergence).
      const shape: StatementShape = {
        head: `INSERT INTO ${table} (`,
        lists: [
          columnList(sorted, (c) => c, ') VALUES ('),
          { lead: '', join: ', ', items: written, tail: ')' },
          ...onConflictLists(dialect, ports, sorted, returningTail(ports, dialect)),
        ],
      };
      // The `?`s bind the value columns in sorted order (the ON CONFLICT / RETURNING tails add no `?`).
      const keys = returned && insertedKeys(ports, table, returned, sorted, resolveColumnType, uncast, { one: written });
      return { ...opOf(shape), ...(keys && { keys }) };
    }
    case 'Update': {
      const set = collectFamily(ports, 'set');
      const setCols = Object.keys(set);
      if (setCols.length === 0) throw new Error(`compileWriteNode: Update requires at least one 'set.<field>' port`);
      // E3 (#118) BATCH update (updateMany): `batch:'true'` — the `key.<col>` family names the match
      // key(s) (parallel arrays), the `set.<col>` family the columns to set (parallel arrays). Reuse
      // the EXISTING json_each/JSON_TABLE batch UPDATE (`sqliteUpdateManyJson`): its text depends only
      // on the key + update columns, so it's FIXED and bakeable. It binds the ONE records-JSON to
      // MULTIPLE `?` (one per SET clause + the WHERE) — each is the SAME `__batchRows` marker, so the
      // codegen seam builds the SAME JSON per `?`. ONE statement for N rows.
      if (stringPort(ports, 'batch') === 'true') {
        const key = collectFamily(ports, 'key');
        const keyCols = Object.keys(key).sort();
        if (keyCols.length === 0) throw new Error(`compileWriteNode: batch Update requires at least one 'key.<field>' port`);
        const updateCols = [...setCols].sort();
        // `skip.<col>`: the records say, one by one, whether they leave the column as it is.
        const skip = collectFamily(ports, 'skip');
        const skipCols = updateCols.filter((c) => c in skip);
        const skipMap = skipCols.length === 0 ? undefined : new Map([[0, new Set(skipCols)]]);
        if (dialect === 'postgres') {
          if (resolveColumnType === undefined) throw new Error(`compileWriteNode: batch update on postgres needs the column-type resolver (schema SoT) to derive the UNNEST element casts.`);
          return pgBatchUpdate(table, keyCols, updateCols, key, set, ports, resolveColumnType, dialect, { skip, skipCols, skipMap });
        }
        // No records exist at compile, so the MySQL JSON_TABLE columns — the KEY included — are typed from
        // the schema (#381); without it the key would be read as text and compared with the column as DOUBLE.
        const columnTypes = resolveColumnType === undefined ? undefined : declaredColumnTypes(resolveColumnType, table, [...keyCols, ...updateCols]);
        const scope = recordedScope(ports);
        const made = updateCols.filter((c) => set[c] instanceof DBToken);
        const shapeOpts = { tableName: table, keyColumns: keyCols, updateColumns: updateCols, records: bytesRecords(ports), made: Object.fromEntries(made.map((c) => [c, set[c] as unknown as DBToken])), ...(returned && { pk: returned.columns }), ...(skipMap === undefined ? {} : { skipMap }), ...(columnTypes !== undefined ? { columnTypes } : {}), uncast, ...(stringPort(ports, 'returning') !== undefined ? { returning: stringPort(ports, 'returning') } : {}), ...(scope.scope !== undefined ? { scope: scope.scope } : {}) };
        const shape: MakeSQL & { readonly keys?: KeysOf } = dialect === 'mysql' ? mysqlUpdateManyJson(shapeOpts) : sqliteUpdateManyJson(shapeOpts);
        // The JSON carries BOTH the key + update columns (in that order); one marker per `?`.
        const listed = updateCols.filter((c) => !made.includes(c));
        const columns = [...keyCols, ...listed, ...skipCols.map((c) => `_skip_${c}`)];
        const refs = [...keyCols.map((c) => key[c]), ...listed.map((c) => set[c]), ...skipCols.map((c) => skip[c])];
        // MySQL joins the records before its SET, and SQLite reads them after it; the default filter's constants are last.
        const scoped = scope.taken() as TxParam[];
        const marker = { __batchRows: { columns, refs, dialect } } as unknown as TxParam;
        const own = made.flatMap((c) => writtenValue(dialect, sqlCastMap, c, set[c]).params as TxParam[]);
        // The keys are read before the write, or after it, of the records alone.
        const { before, after } = shape.keys?.plan ?? {};
        const keys = shape.keys && { ...shape.keys, plan: { ...shape.keys.plan!, before: before ? { ...before, params: [marker, ...scoped] } : null, after: after ? { ...after, params: [marker] } : null } };
        return { sql: shape.sql, params: [...(dialect === 'mysql' ? [marker, ...own] : [...own, marker]), ...scoped], ...(keys && { keys }) };
      }
      const where = whereOf(ports, dialect, table, resolveColumnType, declared);
      // v1 `DBModel._update` emits `<c> = ?::<sqlCast>` PER COLUMN on Postgres (skipping timestamp/date).
      const shape: StatementShape = {
        head: `UPDATE ${table}`,
        lists: [
          { lead: ' SET ', join: ', ', items: setCols.map((c) => { const v = writtenValue(dialect, sqlCastMap, c, set[c]); return { ...v, sql: `${c} = ${v.sql}` }; }), tail: '' },
          whereList(where, returningTail(ports, dialect)),
        ],
      };
      return { ...opOf(shape), ...(returned && { keys: whereKeys(table, returned.columns, setCols.filter((c) => !stringPort(ports, 'kept')?.split(',').includes(c))) }) };
    }
    case 'Delete': {
      const where = whereOf(ports, dialect, table, resolveColumnType, declared);
      const shape: StatementShape = { head: `DELETE FROM ${table}`, lists: [whereList(where, returningTail(ports, dialect))] };
      return { ...opOf(shape), ...(returned && { keys: whereKeys(table, returned.columns) }) };
    }
    default:
      throw new Error(`compileWriteNode: catalog component '${component}' has no write compile (SQL writes: Insert/Update/Delete)`);
  }
}

/** {@link TxOp.keys} of a statement that is sent whole: with its WHERE. */
// @implements CRUD-4-1
export function keysOfWhole(op: TxOp): KeysOf | undefined {
  const where = op.shape?.lists[op.shape.lists.length - 1];
  if (op.keys?.shared !== true || where === undefined) return op.keys;
  return withWhere(op.keys, textOf({ head: '', lists: [{ ...where, lead: '', tail: '', tailParams: [] }] }));
}

