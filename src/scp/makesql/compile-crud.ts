/**
 * litedbmodel v2 SCP — CRUD compile → `makeSQL` bundles, by driving the ORIGINAL
 * dialect SQL builders (`postgresSqlBuilder` / `mysqlSqlBuilder` / `sqliteSqlBuilder`).
 * The produced `{ sql, params }` of an INSERT and of a batch UPDATE:
 *
 *   INSERT single (+per-col `?::sqlCast` on PG) & batch (PG UNNEST + type inference /
 *   MySQL·SQLite JSON param) + ON CONFLICT (DO NOTHING / DO UPDATE incl. `= 'all'`
 *   → all columns) + RETURNING (bare / `t.col` alias / `table.col` / MySQL simulate);
 *   UPDATE batch (PG UNNEST / MySQL JOIN / SQLite CASE-WHEN) + SKIP-column.
 *
 * These delegate to the SAME builders the runtime uses, so parity is by construction.
 */

import { postgresSqlBuilder } from '../../drivers/PostgresSqlBuilder';
import { mysqlSqlBuilder } from '../../drivers/MysqlSqlBuilder';
import { sqliteSqlBuilder } from '../../drivers/SqliteSqlBuilder';
import type {
  SqlBuilder,
  InsertBuildOptions,
  UpdateManyBuildOptions,
} from '../../drivers/types';
import { DBToken, isDefault } from '../../DBValues';
import { getSqlCastFormatter } from '../../drivers';
import { takeScope } from '../../drivers/types';
import type { MakeSQL } from './makesql';
import { digitsOf, fitsDecimal, isTextType, NO_NUMBER, placeInList, type ColumnTypes } from './json-array';
import { storedText } from '../../Column';
import { insertKeys, updatedKeys, type KeysOf, type PrimaryKey } from './mysql-returning';
import {
  writtenReads,
  sqliteInsertJson,
  sqliteUpdateManyJson,
  rowsHaveDbToken,
} from './json-batch';
import type { Dialect } from './handler';

/** The original dialect builder for a dialect (the exact object the runtime uses). */
// @implements CONF-1
export function builderFor(dialect: Dialect): SqlBuilder {
  switch (dialect) {
    case 'postgres':
      return postgresSqlBuilder;
    case 'mysql':
      return mysqlSqlBuilder;
    case 'sqlite':
      return sqliteSqlBuilder;
  }
}

// ============================================================================
// INSERT (single & batch) — driven by the original `buildInsert`.
// ============================================================================

/**
 * Compile INSERT (single or batch) to a `makeSQL` bundle via the original
 * `buildInsert`. Single-row on PG carries per-col `?::sqlCast`; batch on PG uses UNNEST
 * with type inference; MySQL/SQLite use multi-VALUES. ON CONFLICT / RETURNING are the
 * original's exact verbs. `onConflictUpdate: 'all'` expands to every column (the
 * builder's fallback), so an empty DO-UPDATE never breaks.
 */
// @implements CRUD-5, CRUD-2
export function compileInsert(dialect: Dialect, options: InsertBuildOptions): MakeSQL {
  const { sql, params } = builderFor(dialect).buildInsert(options);
  return { sql, params };
}

/**
 * Options for a heterogeneous `createMany`, mirroring the inputs `DBModel._insert` has
 * AFTER serialization: the serialized `records`, their paired `rawRecords`, the shared
 * `sqlCastMap` / ON CONFLICT / RETURNING. The per-group `columns` are DERIVED here (not
 * supplied) — this is the whole point of the grouping.
 */
// @implements WRITE-1, CRUD-5
export interface InsertManyBuildOptions {
  tableName: string;
  /** Serialized records (as `DBModel._insert` holds them after `serializeRecord`). */
  records: Record<string, unknown>[];
  /** Raw records before serialization, paired 1:1 with `records` (PG UNNEST path). */
  rawRecords?: Record<string, unknown>[];
  sqlCastMap?: Map<string, string>;
  onConflict?: string[];
  onConflictIgnore?: boolean;
  onConflictUpdate?: 'all' | string[];
  returning?: string;
  /** The one record is not a list: a statement of its values. */
  one?: boolean;
  /** MySQL, which has no RETURNING: the primary key `returning` names, and the declared types of the columns. */
  pk?: PrimaryKey;
  columnTypes?: ColumnTypes;
  uncast?: ReadonlySet<string>;
}

/** An INSERT of {@link compileInsertMany}, the records it writes, and on MySQL how their keys are known. */
// @implements CRUD-8, CRUD-4-1
export interface InsertStatement extends MakeSQL {
  readonly records: readonly Record<string, unknown>[];
  readonly keys?: KeysOf;
}

/**
 * Compile a (possibly heterogeneous) `createMany` into a COMPOSITION of `makeSQL`
 * INSERT components — one per column-set group, exactly as `DBModel._insert`
 * (`src/DBModel.ts:928-1020`) groups records and emits one `buildInsert` per group.
 *
 * A `createMany` whose rows carry DIFFERENT column subsets is not one INSERT: the
 * production write path groups rows by their sorted-column-set pattern
 * (`patternKey = recordColumns.sort().join(',')`) so each batch INSERT is homogeneous
 * (no DEFAULT keyword), and emits ONE statement per group. In the `makeSQL` model that
 * is precisely a composition of several INSERT components — no new vocabulary. This
 * function reproduces that grouping byte-for-byte:
 *
 *  - column detection per row drops `undefined` and DEFAULT immediates, exactly as
 *    `_insert:940-946 / 958-964`;
 *  - columns are CANONICAL sorted (`recordColumns.sort()`), the pattern key is the
 *    joined sorted columns, group order is first-seen insertion order (`Map`), and each
 *    group carries its serialized + raw records paired — mirroring `_insert:955-975`;
 *  - each group's SQL text comes from the SAME original `buildInsert` (`compileInsert`),
 *    so every component is byte-identical to the statement `_insert` sends for that
 *    group.
 *
 * The returned components are the full
 * multi-statement `createMany` the production path executes.
 */
// @implements WRITE-1, SQL-2, CRUD-5, CRUD-8
export function compileInsertMany(dialect: Dialect, options: InsertManyBuildOptions): InsertStatement[] {
  const { records, rawRecords, tableName, sqlCastMap, onConflict, onConflictIgnore, onConflictUpdate, returning, one = false } = options;

  // A list of rows is refused here; `create()` writes what the published version does.
  if (dialect === 'mysql' && !one) for (const record of records) for (const column of Object.keys(record)) assertValue(column, record[column]);

  // A NULL is a value MySQL makes, as one that is left out.
  const made = dialect === 'mysql' && !one && returning !== undefined ? options.pk?.autoInc : undefined;
  const leavesOut = (key: string, val: unknown): boolean => val === undefined || (val === null && key === made) || isDefault(val);
  // MySQL makes a 0 too. Where it makes the ids of some records only, each run of one kind is a statement: the keys come in the order given.
  const kind = (r: Record<string, unknown>): string => (leavesOut(made!, r[made!]) ? 'none' : !(r[made!] instanceof DBToken) && BigInt(r[made!] as bigint) === 0n ? 'zero' : 'given');
  const first = made == null ? '' : kind(records[0]);
  const mixed = made != null && records.some((r) => kind(r) !== first);

  // Group records by their sorted-column-set pattern — mirrors DBModel._insert:928-975
  // exactly (fast single-record path + multi-record Map grouping, same DEFAULT/undefined
  // filtering, same canonical sort, same first-seen group order, same raw/serialized pair).
  const grouped = new Map<string, {
    columns: string[];
    records: Record<string, unknown>[];
    rawRecords: Record<string, unknown>[];
  }>();

  if (records.length === 1) {
    const record = records[0];
    const recordColumns: string[] = [];
    for (const key of Object.keys(record)) {
      const val = record[key];
      if (!leavesOut(key, val)) {
        recordColumns.push(key);
      }
    }
    recordColumns.sort();
    grouped.set('_', { columns: recordColumns, records: [record], rawRecords: [rawRecords ? rawRecords[0] : record] });
  } else {
    let run = 0;
    let last = '';
    // The columns of the record before, as it lists them, and its group: most records of a call list the same.
    let before: readonly string[] = [];
    let group: { columns: string[]; records: Record<string, unknown>[]; rawRecords: Record<string, unknown>[] } | undefined;
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      const listed = Object.keys(record).filter((key) => !leavesOut(key, record[key]));
      if (mixed || group === undefined || listed.length !== before.length || listed.some((key, at) => key !== before[at])) {
        before = listed;
        const recordColumns = [...listed].sort();
        let patternKey = recordColumns.join(',');
        if (mixed) {
          const of = `${kind(record)} ${patternKey}`;
          if (of !== last) run++;
          [last, patternKey] = [of, String(run)];
        }
        group = grouped.get(patternKey);
        if (group === undefined) grouped.set(patternKey, (group = { columns: recordColumns, records: [], rawRecords: [] }));
      }
      group.records.push(record);
      group.rawRecords.push(rawRecords ? rawRecords[i] : record);
    }
  }

  // MySQL reads a number as the place of a value of an ENUM. In a column that is of texts, or of no known type, one beside a text is written as its text.
  if (dialect === 'mysql' && !one) for (const { columns, records: of } of grouped.values()) for (const c of columns) {
    if (options.columnTypes === undefined || !(options.columnTypes[c] === undefined || isTextType(options.columnTypes[c])) || !of.some((r) => typeof r[c] === 'string')) continue;
    of.forEach((r, i) => {
      const v = r[c];
      if ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'bigint' || typeof v === 'boolean') of[i] = { ...r, [c]: storedText(v) };
    });
  }

  // One makeSQL INSERT component per group.
  //
  //  - PostgreSQL: UNCHANGED — the original `buildInsert` (UNNEST batch, byte-identical).
  //  - MySQL/SQLite: the single-JSON-param form (JSON_TABLE / json_each), UNLESS the
  //    group carries a DBToken value (e.g. `NOW()`) which can't be JSON-encoded — then it
  //    falls back to the original `buildInsert` multi-VALUES for that group (correctness),
  //    or on SQLite a number it may read wrong out of the JSON.
  const components: InsertStatement[] = [];
  const groups = [...grouped.values()].flatMap((g) => {
    // SQL has no place in a list: which of its records a duplicate left out is told of each by itself.
    const each = dialect === 'mysql' && !one && onConflictIgnore === true && returning !== undefined && rowsHaveDbToken(g.records, g.columns);
    return each ? g.records.map((r, i) => ({ columns: g.columns, records: [r], rawRecords: [g.rawRecords[i]], one: true })) : [{ ...g, one }];
  });
  for (const { columns, records: groupRecords, rawRecords: groupRawRecords, one } of groups) {
    // The keys are asked of the records that are no duplicate: of a list, a plain INSERT fails on one.
    const plain = dialect === 'mysql' && !one && onConflictIgnore === true && returning !== undefined;
    const written = (of: Record<string, unknown>[], raw: Record<string, unknown>[]): MakeSQL =>
      compileInsert(dialect, { tableName, columns, records: of, batch: !one, rawRecords: raw, sqlCastMap, ...(plain ? {} : { onConflict, onConflictIgnore, onConflictUpdate }), returning });
    const some = (of: readonly number[]): MakeSQL => written(of.map((i) => groupRecords[i]), of.map((i) => groupRawRecords[i]));
    const answer = {
      records: groupRecords,
      ...(dialect === 'mysql' && returning !== undefined && options.pk !== undefined ? { keys: insertedKeys({ ...options, one }, options.pk, columns, groupRecords, some) } : {}),
    };
    // MySQL writes its values in the statement, as the published version does.
    if (dialect === 'sqlite' && !one && !rowsHaveDbToken(groupRecords, columns)) {
      const jsonOpts = { tableName, columns, records: groupRecords, onConflict, onConflictIgnore, onConflictUpdate, returning };
      const { sql, params, far } = sqliteInsertJson({ ...jsonOpts, columnTypes: options.columnTypes, lists: true });
      if (!far) {
        components.push({ sql, params, ...answer });
        continue;
      }
    }
    components.push({ ...written(groupRecords, groupRawRecords), ...answer });
  }
  return components;
}

/** How the keys of the records of one INSERT are known on MySQL. */
// @implements CRUD-4-1
function insertedKeys(options: InsertManyBuildOptions, pk: PrimaryKey, columns: readonly string[], records: Record<string, unknown>[], write: (of: readonly number[]) => MakeSQL): KeysOf {
  const { tableName: table, columnTypes = {}, onConflict: conflict, onConflictIgnore: ignore, one } = options;
  const id = pk.autoInc;
  // The records of a statement are of one kind. The key of a 0 is read as that of a record with no id.
  const zero = one !== true && id !== null && columns.includes(id) && BigInt(records[0][id] as bigint) === 0n;
  const named = [...new Set([...pk.columns, ...(conflict ?? [])])];
  return insertKeys({
    table, pk, columns: zero ? columns.filter((c) => c !== id) : columns, types: columnTypes, uncast: options.uncast, idsGiven: true,
    ...(conflict === undefined ? {} : { conflict }),
    ...(ignore === undefined ? {} : { ignore }),
    ...(one === true
      ? { one: columns.map((column) => ({ column, sql: records[0][column] instanceof DBToken ? '' : '?', params: [records[0][column]] })) }
      : {
          sqlColumns: new Set(named.filter((c) => records.some((r) => r[c] instanceof DBToken))),
          rows: (of: readonly string[]) => records.map((r) => of.map((c) => r[c])),
          ...(ignore === true ? { write, reads: writtenReads(zero ? columns.filter((c) => c !== id) : columns, records) } : {}),
        }),
  });
}

/** Fails for what a statement of MySQL with its values written in it would store as a NULL or as something else than it is. */
// @implements CRUD-4, CRUD-6
function assertValue(column: string, v: unknown): void {
  if (typeof v === 'function' || typeof v === 'symbol') throw new TypeError(`a ${typeof v} is no value of a statement (in '${column}')`);
  if (v instanceof Date && Number.isNaN(v.getTime())) throw new TypeError(`a time that is none is no value of a statement (in '${column}')`);
}

/** {@link digitsOf} of a key that is a number or the text of one. */
// @implements CRUD-6, COL-3
const keyDigits = (v: unknown): readonly [number, number] | undefined => (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint' ? digitsOf(v) : undefined);

/** A batch UPDATE of MySQL with its rows written in the statement (`VALUES ROW(…)`), as the published version writes one. */
// @implements CRUD-6, SQL-2
function mysqlUpdateManyValues(options: UpdateManyBuildOptions & { pk?: readonly string[] }, columnTypes: ColumnTypes = {}): { sql: string; params: unknown[]; joined: MakeSQL; skipped: string[] } {
  const { tableName, keyColumns, updateColumns, records, skipMap = new Map(), scope } = options;
  const skipped = updateColumns.filter((c) => [...skipMap.values()].some((s) => s.has(c)));
  const columns = [...keyColumns, ...updateColumns];
  // MySQL compares a text of another column with a number column as DOUBLE, which finds its neighbours too: a key column with
  // the text of a number among its keys has the number of each beside it, which a number column must hold as well.
  // So has one beside it that is a number: MySQL compares all of them as texts then. In a column of texts a number is written as its text.
  const exact = keyColumns.filter((c) => records.some((r) => keyDigits(r[c]) !== undefined && (typeof r[c] === 'string' || isTextType(columnTypes[c]))));
  // The type of a number column of the table of values: the decimals that the integer digits of its keys leave of 65.
  const scales = new Map(exact.map((c) => [c, Math.min(30, 65 - Math.min(65, records.reduce((most, r) => Math.max(most, keyDigits(r[c])?.[0] ?? 0), 0)))]));
  // A key with more digits than that type holds names no row of a column of numbers but a DOUBLE: rounded, it would name
  // another, so it is marked.
  const holds = (c: string, v: unknown): boolean => {
    const digits = keyDigits(v);
    return digits === undefined || (digits[0] <= 65 - scales.get(c)! && digits[1] <= scales.get(c)!);
  };
  const params: unknown[] = [];
  const cell = (v: unknown): string => (v instanceof DBToken ? v.compile(params, undefined, getSqlCastFormatter('mysql')) : (params.push(v), '?'));
  // A table of values takes one type for a column, which could store other values than a row written alone does. A number
  // with decimals or an exponent makes the integers of its column its type: in a column of texts those are written as the
  // texts a row written alone stores. Integers and booleans alone stay numbers, which a BIT or an ENUM takes as they are.
  // A number with an exponent makes the column a DOUBLE, which rounds a half to even and loses the digits of a long
  // integer: beside one of those it is written as a DECIMAL.
  const fraction = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && (!Number.isInteger(v) || String(v).includes('e'));
  // A key is compared with its column, as texts in a column of texts.
  const textual = new Set(columns.filter((c) => isTextType(columnTypes[c]) && (keyColumns.includes(c) || records.some((r) => fraction(r[c])))));
  const changed = (v: unknown): boolean => (typeof v === 'number' && Math.abs(v % 1) === 0.5) || (typeof v === 'bigint' && BigInt(Number(v)) !== v);
  const asDecimal = new Set(columns.filter((c) => (columnTypes[c] ?? '') !== '' && records.some((r) => changed(r[c]))));
  const value = (c: string, v: unknown): string => {
    assertValue(c, v);
    if ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'bigint' || typeof v === 'boolean') {
      if (textual.has(c)) return cell(storedText(v));
      // Only where that holds every digit: none of the number is lost.
      if (asDecimal.has(c) && typeof v === 'number' && String(v).includes('e') && fitsDecimal(String(v))) {
        params.push(String(v));
        return 'CAST(? AS DECIMAL(65,30))';
      }
    }
    // A key with an offset names its moment, as in a list.
    const place = keyColumns.includes(c) ? placeInList(columnTypes[c])(v) : '?';
    return place === '?' ? cell(v) : (params.push(v), place);
  };
  // SQL of a record that names a column of the updated table cannot be in the table of values: it is written in SET, and a
  // record says by a number which SQL of its column is its own. Any other SQL stays in the table of values, as the
  // published version writes it, so that many different ones are not many branches of one CASE.
  const own = [...new Set([...Object.keys(columnTypes), ...columns, ...(options.pk ?? [])])].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const namesColumn = new RegExp(`(?<![\\p{L}\\p{N}_$])(?:${own.join('|')})(?![\\p{L}\\p{N}_$]|\\s*\\()`, 'iu');
  const written = new Map<string, { of: number[]; kinds: { kind: number; sql: string; params: unknown[] }[] }>();
  for (const c of updateColumns) {
    if (keyColumns.includes(c) || options.pk?.includes(c)) continue;
    const kinds = new Map<string, { kind: number; sql: string; params: unknown[] }>();
    const of = records.map((r) => {
      const v = r[c];
      if (!(v instanceof DBToken)) return 0;
      const bound: unknown[] = [];
      const sql = v.compile(bound, undefined, getSqlCastFormatter('mysql'));
      if (!namesColumn.test(sql)) return 0;
      const key = JSON.stringify([sql, bound], (_, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x));
      let kind = kinds.get(key);
      if (kind === undefined) kinds.set(key, (kind = { kind: kinds.size + 1, sql, params: bound }));
      return kind.kind;
    });
    if (kinds.size > 0) written.set(c, { of, kinds: [...kinds.values()] });
  }
  const apart = [...written.keys()];
  // A column written apart is in the table of values under a name of its own, and only where a record gives it something.
  const listed = columns.filter((c) => !written.has(c) || records.some((r, i) => written.get(c)!.of[i] === 0 && r[c] !== undefined));
  const number = (c: string, v: unknown): string => (params.push(keyDigits(v) !== undefined && holds(c, v) ? v : null), `CAST(? AS DECIMAL(65,${scales.get(c)}))`);
  const long = exact.filter((c) => records.some((r) => !holds(c, r[c])));
  const rows = records.map((r, i) => `ROW(${[
    ...listed.map((c) => value(c, written.get(c)?.of[i] ? null : r[c])),
    ...apart.map((c) => cell(written.get(c)!.of[i])),
    ...exact.map((c) => number(c, r[c])),
    ...long.map((c) => cell(!holds(c, r[c]))),
    ...skipped.map((c) => cell(skipMap.get(i)?.has(c) === true)),
  ].join(', ')})`);
  const numbered = (c: string): string => {
    const held = `v._number_${c} IS NULL OR t.${c} = v._number_${c}`;
    return long.includes(c) ? `IF(v._long_${c}, JSON_TYPE(JSON_EXTRACT(JSON_ARRAY(t.${c}), '$[0]')) = 'DOUBLE', ${held})` : `(${held})`;
  };
  // The number is compared only where the text matches, so that the key is read by its index and no other row with a number.
  const on = keyColumns.map((c) => (exact.includes(c)
    ? `t.${c} = v.${c} AND IF(t.${c} = v.${c}, ${NO_NUMBER(`t.${c}`)} OR ${numbered(c)}, FALSE)`
    : `t.${c} = v.${c}`)).join(' AND ');
  const joinParams = [...params];
  const set = updateColumns.map((c) => {
    const own = written.get(c);
    let read = `v.${c}`;
    if (own !== undefined) {
      const cases = own.kinds.map(({ kind, sql, params: its }) => {
        for (const p of its) params.push(p);
        return `WHEN ${kind} THEN ${sql}`;
      });
      read = `CASE v._sql_${c} ${cases.join(' ')} ELSE ${listed.includes(c) ? `v._v_${c}` : `t.${c}`} END`;
    }
    return `t.${c} = ${skipped.includes(c) ? `IF(v._skip_${c}, t.${c}, ${read})` : read}`;
  });
  const filter = takeScope(scope, params, 't');
  const names = [...listed.map((c) => (written.has(c) ? `_v_${c}` : c)), ...apart.map((c) => `_sql_${c}`),...exact.map((c) => `_number_${c}`), ...long.map((c) => `_long_${c}`), ...skipped.map((c) => `_skip_${c}`)];
  const joined = `${tableName} AS t JOIN (VALUES ${rows.join(', ')}) AS v(${names.join(', ')}) ON ${on}`;
  const sql = `UPDATE ${joined} SET ${set.join(', ')}`;
  return { sql: filter === '' ? sql : `${sql} WHERE ${filter}`, params, joined: { sql: joined, params: joinParams }, skipped };
}

// ============================================================================
// UPDATE batch — driven by the original `buildUpdateMany`.
// ============================================================================

/**
 * Compile a batch UPDATE: PG has a parameter per column (`SET c = v.c FROM UNNEST(?::t[], …) AS v(cols) WHERE t.k = v.k`),
 * MySQL and SQLite the JSON of the records as ONE. A record leaves a column out by `skipMap`, and may give SQL for it
 * (`dbNow()`). `columnTypes` are the declared types of the key + update columns (they type the MySQL JSON_TABLE columns).
 */
// @implements CRUD-6, SQL-2, COND-6
export function compileUpdateMany(dialect: Dialect, options: UpdateManyBuildOptions & { pk?: readonly string[]; uncast?: ReadonlySet<string> }, columnTypes?: ColumnTypes): MakeSQL & { readonly keys?: KeysOf } {
  // MySQL writes its values in the statement, as the published version does.
  if (dialect === 'mysql') {
    const { tableName: table, pk, keyColumns: keys, updateColumns: set, records, skipMap, scope } = options;
    const { sql, params, joined, skipped } = mysqlUpdateManyValues(options, columnTypes);
    if (pk === undefined) return { sql, params };
    const scoped: unknown[] = [];
    const sqlOf = (v: unknown): MakeSQL | undefined => {
      const params: unknown[] = [];
      return v instanceof DBToken ? { sql: v.compile(params, undefined, getSqlCastFormatter('mysql')), params } : undefined;
    };
    const filter = { sql: takeScope(scope, scoped, 't'), params: scoped };
    return { sql, params, keys: updatedKeys({ joined, skipped, table, pk, types: columnTypes ?? {}, uncast: options.uncast, keys, set, records, skips: (i, c) => skipMap?.get(i)?.has(c) === true, sqlOf, filter }) };
  }
  if (dialect === 'sqlite') return sqliteUpdateManyJson({ ...options, columnTypes, lists: true });
  const { sql, params } = postgresSqlBuilder.buildUpdateMany(options);
  return { sql, params };
}
