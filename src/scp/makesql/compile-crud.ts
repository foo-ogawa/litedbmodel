/**
 * litedbmodel v2 SCP — CRUD compile → `makeSQL` bundles, by driving the ORIGINAL
 * dialect SQL builders (`postgresSqlBuilder` / `sqliteSqlBuilder`).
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
import { sqliteSqlBuilder } from '../../drivers/SqliteSqlBuilder';
import type {
  SqlBuilder,
  InsertBuildOptions,
  UpdateManyBuildOptions,
} from '../../drivers/types';
import { isDefault } from '../../DBValues';
import type { MakeSQL } from './makesql';
import type { ColumnTypes } from "./json-array";
import {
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
  columnTypes?: ColumnTypes;
}

/** An INSERT of {@link compileInsertMany} and the records it writes. */
// @implements CRUD-8, CRUD-4-1
export interface InsertStatement extends MakeSQL {
  readonly records: readonly Record<string, unknown>[];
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

  const leavesOut = (val: unknown): boolean => val === undefined || isDefault(val);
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
      if (!leavesOut(val)) {
        recordColumns.push(key);
      }
    }
    recordColumns.sort();
    grouped.set('_', { columns: recordColumns, records: [record], rawRecords: [rawRecords ? rawRecords[0] : record] });
  } else {
    // The columns of the record before, as it lists them, and its group: most records of a call list the same.
    let before: readonly string[] = [];
    let group: { columns: string[]; records: Record<string, unknown>[]; rawRecords: Record<string, unknown>[] } | undefined;
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      const listed = Object.keys(record).filter((key) => !leavesOut(record[key]));
      if (group === undefined || listed.length !== before.length || listed.some((key, at) => key !== before[at])) {
        before = listed;
        const recordColumns = [...listed].sort();
        const patternKey = recordColumns.join(',');
        group = grouped.get(patternKey);
        if (group === undefined) grouped.set(patternKey, (group = { columns: recordColumns, records: [], rawRecords: [] }));
      }
      group.records.push(record);
      group.rawRecords.push(rawRecords ? rawRecords[i] : record);
    }
  }

  // One makeSQL INSERT component per group.
  //
  //  - PostgreSQL: UNCHANGED — the original `buildInsert` (UNNEST batch, byte-identical).
  //  - SQLite: the single-JSON-param form (json_each), UNLESS the
  //    group carries a DBToken value (e.g. `NOW()`) which can't be JSON-encoded — then it
  //    falls back to the original `buildInsert` multi-VALUES for that group (correctness),
  //    or on SQLite a number it may read wrong out of the JSON.
  const components: InsertStatement[] = [];
  for (const { columns, records: groupRecords, rawRecords: groupRawRecords } of grouped.values()) {
    const written = (of: Record<string, unknown>[], raw: Record<string, unknown>[]): MakeSQL =>
      compileInsert(dialect, { tableName, columns, records: of, batch: !one, rawRecords: raw, sqlCastMap, onConflict, onConflictIgnore, onConflictUpdate, returning });
    const answer = {
      records: groupRecords,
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

// ============================================================================
// UPDATE batch — driven by the original `buildUpdateMany`.
// ============================================================================

/**
 * Compile a batch UPDATE: PG has a parameter per column (`SET c = v.c FROM UNNEST(?::t[], …) AS v(cols) WHERE t.k = v.k`),
 * SQLite the JSON of the records as ONE. A record leaves a column out by `skipMap`, and may give SQL for it
 * (`dbNow()`). `columnTypes` are the declared types of the key + update columns (they type the MySQL JSON_TABLE columns).
 */
// @implements CRUD-6, SQL-2, COND-6
export function compileUpdateMany(dialect: Dialect, options: UpdateManyBuildOptions, columnTypes?: ColumnTypes): MakeSQL {
  if (dialect === 'sqlite') return sqliteUpdateManyJson({ ...options, columnTypes, lists: true });
  const { sql, params } = postgresSqlBuilder.buildUpdateMany(options);
  return { sql, params };
}
