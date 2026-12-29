/**
 * litedbmodel v2 SCP — RELATION batch-load compile → `makeSQL`, reproducing the
 * ORIGINAL `LazyRelation` SQL text byte-for-byte across all shapes and dialects:
 *
 *   single-key, unlimited:
 *     PG           `SELECT … FROM t WHERE t.key = ANY(?::type[])[ AND <filters>][ ORDER BY …]`
 *     MySQL/SQLite `SELECT … FROM t WHERE t.key IN (?, …)[ AND <filters>][ ORDER BY …]`
 *   single-key, per-parent limit:
 *     PG           `SELECT t.* FROM unnest(?::type[]) AS _keys(key) CROSS JOIN LATERAL
 *                    (SELECT <columns> FROM t WHERE t.key = _keys.key[ AND <filters>] ORDER BY … LIMIT n) t`
 *     MySQL/SQLite `WITH ranked AS (SELECT <columns>, ROW_NUMBER() OVER (PARTITION BY key ORDER BY …) AS _lm_rn
 *                    FROM t WHERE key IN (?, …)[ AND <filters>]) SELECT <columns> FROM ranked WHERE _lm_rn <= n`
 *   composite-key, unlimited:
 *     PG           `SELECT … FROM t JOIN unnest(?::t1[], ?::t2[]) AS _u(a1, a2) ON t.k1=_u.a1 AND …`
 *     MySQL/SQLite `SELECT … FROM t WHERE (k1, k2) IN ((?, ?), …)`
 *   composite-key, per-parent limit: PG LATERAL composite / others ROW_NUMBER composite.
 *
 * The STATIC composite forms ({@link compileCompositeKeyStaticUnlimited} /
 * {@link compileCompositeKeyStaticLimited}) deviate from those v1 texts on EVERY dialect: they bind
 * the key set as ONE array-of-tuples param (RESULT parity, not byte-identity) so a composite batch
 * rides the same three-leaf transport as everything else. The v1 texts stay proven by the
 * value-expanding builders below.
 *
 * The PG type text (`?::type[]`) is of the declared column. The .rs regressions are NOT reproduced: PG
 * per-parent-limit is LATERAL (not ROW_NUMBER), and PG types are sqlCast-driven (not
 * text-folded).
 *
 * Inner SELECTs reuse {@link compileSelect} — the same text `buildSelectSQL` yields —
 * so the whole shape is byte-faithful to the original relation builder.
 */

import { FILTER, mergeConditions, type ConditionObject } from '../../DBConditions';
import { pgAnyBytes, pgBytes, tupleInPredicate, PLACEHOLDER_KEYS } from './json-array';
import type { MakeSQL } from './makesql';
import { BYTES, pgElementType } from '../coltype';
import { compileSelect, pageCountText, type SelectDesc } from './compile-select';
import type { Dialect } from './handler';
import { isTypedByColumn, pgAnyOf, pgArrayOfQuery, pgUnnestArray } from '../../drivers/pg-array-param';
import { keyNames, selectOf, tableOf } from '../../drivers/types';
import { Unsupported } from '../unsupported';

// @implements REL-1, REL-3
export interface RelationCompileBase {
  dialect: Dialect;
  tableName: string;
  /** SELECT column list (default `*`). */
  select?: string;
  /** Optional relation `where`-filter conditions (`config.conditions`), merged in. */
  conditions?: ConditionObject;
  /** GROUP BY clause (raw text): of a batch without a limit. */
  group?: string;
  /** ORDER BY clause (raw text), or undefined. */
  order?: string;
  /** Per-column sqlCast map (drives PG `?::type[]`). */
  sqlCastMap?: Map<string, string>;
  /** The query of a QUERY model, whose name is `tableName`. */
  cte?: SelectDesc['cte'];
}

/** The PostgreSQL array type of the keys: of the declared column, which their values do not tell in every language alike. */
// @implements REL-1-1
function pgKeysType(opts: RelationCompileBase & { targetKey: string }): string {
  const sqlCast = opts.sqlCastMap?.get(opts.targetKey);
  if (sqlCast === undefined) throw new Unsupported(`the type of the key '${opts.targetKey}' of '${opts.tableName}' is not declared`);
  return `${sqlCast}[]`;
}

export { PLACEHOLDER_KEYS };

/** The same for the one list of composite keys of MySQL and SQLite. */
// @implements REL-1-1
const PLACEHOLDER_TUPLES: unknown[][] = [PLACEHOLDER_KEYS];

/** The place of composite keys: MySQL takes a list for each column, SQLite the one list. */
// @implements REL-1-1
const keysOf = (dialect: Dialect, columns: readonly string[]): unknown[] => (dialect === 'mysql' ? columns.map(() => PLACEHOLDER_KEYS) : PLACEHOLDER_TUPLES);

// @implements REL-1-1
const PLACEHOLDER_JSON = JSON.stringify(PLACEHOLDER_KEYS);

/** Is `param` of a compiled batch the place of the keys? A list of single keys is JSON on MySQL and SQLite. */
// @implements REL-1-1
export const isKeySet = (param: unknown): boolean => param === PLACEHOLDER_KEYS || param === PLACEHOLDER_TUPLES || param === PLACEHOLDER_JSON;

/** The STATIC composite-key builders' options: {@link RelationCompileBase} + the key columns' declared types. */
// @implements REL-1-1
export interface CompositeStaticBase extends RelationCompileBase {
  /**
   * The DECLARED SQL type of each key column, positional with `targetKeys` — the schema SoT, never the
   * values, which are unknown at compile and empty at call time often enough to matter. Each dialect
   * derives its own key typing from it: PostgreSQL casts the array of each ({@link pgKeyArray}, so
   * the JOIN compares `bigint = bigint` instead of `… = text`), MySQL reads each key element as the
   * column's type ({@link import('./json-array').tupleInPredicate}, #376). Required on PostgreSQL.
   */
  readonly keyTypes?: readonly string[];
}

/**
 * PostgreSQL: the values of a key `column` as an array to `UNNEST`, of `type`. A text and a time take the type of the column,
 * and of a model of a QUERY that of the query: from its text, since a second reference to the CTE would stop PostgreSQL from
 * inlining it.
 */
// @implements REL-1-1, QM-1
export function pgKeyArray(table: string, column: string, type: string, values: unknown, query: { readonly sql: string; readonly params: readonly unknown[] } | null | undefined): { readonly sql: string; readonly params: readonly unknown[]; readonly readsQuery: boolean } {
  if (type === BYTES) return { sql: pgBytes('hex'), params: [values], readsQuery: false };
  const arrayType = `${type}[]`;
  if (query && isTypedByColumn(arrayType)) return { sql: pgArrayOfQuery(arrayType, query.sql, column), params: [values, ...query.params], readsQuery: true };
  return { sql: pgUnnestArray(arrayType, tableOf(table).table, column), params: [values], readsQuery: false };
}

/** {@link pgKeyArray} of each composite key, of the declared types. */
// @implements REL-1-1
function pgKeyArraysOf({ tableName, keyTypes, cte }: CompositeStaticBase, targetKeys: readonly string[]): ReturnType<typeof pgKeyArray>[] {
  return targetKeys.map((key, i) => {
    const declared = keyTypes?.[i];
    if (declared === undefined || declared === '') throw new Unsupported(`the type of the key '${key}' of '${tableName}' is not declared`);
    return pgKeyArray(tableName, key, declared === BYTES ? BYTES : pgElementType(declared), PLACEHOLDER_KEYS, cte);
  });
}

/**
 * PostgreSQL: the rows of the composite keys, an `unnest` of one array for each column (`arrays`), joined to the table `ref`.
 * The relations of `DBModel` are read by it too.
 */
// @implements REL-1-1, REL-2
export function pgKeysJoin(ref: string, targetKeys: readonly string[], arrays: readonly string[]): { readonly rows: string; readonly names: string; readonly unnest: string; readonly on: string } {
  const { rows, columns } = keyNames(ref, targetKeys);
  return { rows, names: columns.join(', '), unnest: `unnest(${arrays.join(', ')})`, on: targetKeys.map((key, i) => `${ref}.${key} = ${rows}.${columns[i]}`).join(' AND ') };
}

/** PostgreSQL: a read of `limit` rows for each of the composite keys: `inner` reads those of one, whose values are `_keys.key0`, … */
// @implements REL-1-1, REL-3
export function pgKeysLateral(ref: string, arrays: readonly string[], inner: string): string {
  return `SELECT ${ref}.* FROM unnest(${arrays.join(', ')}) AS _keys(${arrays.map((_, i) => `key${i}`).join(', ')}) CROSS JOIN LATERAL (${inner}) ${ref}`;
}

/** The condition of the `inner` of {@link pgKeysLateral}. */
// @implements REL-1-1, REL-3
export const pgKeysOfOne = (ref: string, targetKeys: readonly string[]): string => targetKeys.map((key, i) => `${ref}.${key} = _keys.key${i}`).join(' AND ');

/**
 * The composite-key batch. The number of the keys is no part of its text: PostgreSQL takes an array for each key column
 * ({@link pgKeysJoin}), MySQL a list for each, whose values are written at the call, and SQLite one JSON list of tuples,
 * `[[k1a,k2a],[k1b,k2b],…]`, read by `json_each` by position (`$[0]`, `$[1]`, …).
 */
// @implements REL-1, REL-1-1, REL-2
export function compileCompositeKeyStaticUnlimited(
  opts: CompositeStaticBase & { targetKeys: string[] },
): MakeSQL {
  const { tableName, targetKeys } = opts;
  if (opts.dialect === 'postgres') {
    const { ref } = tableOf(tableName);
    const keys = pgKeyArraysOf(opts, targetKeys);
    const keyParams = keys.flatMap((key) => key.params);
    const { rows, names, unnest, on } = pgKeysJoin(ref, targetKeys, keys.map((key) => key.sql));
    const read = { dialect: opts.dialect, tableName, select: selectOf(ref, opts.select ?? '*'), conditions: opts.conditions, group: opts.group, order: opts.order };
    if (opts.cte === undefined || !keys.some((key) => key.readsQuery)) return compileSelect({ ...read, cte: opts.cte, join: `JOIN ${unnest} AS ${rows}(${names}) ON ${on}`, joinParams: keyParams });
    // Keys that hold the QUERY go into a CTE before the model's own: past it, a QUERY named as the table it reads would read itself.
    const { sql, params } = compileSelect({ ...read, join: `JOIN ${rows} ON ${on}` });
    return { sql: `WITH ${rows} AS (SELECT * FROM ${unnest} AS _k(${names})), ${opts.cte.name} AS (${opts.cte.sql}) ${sql}`, params: [...keyParams, ...opts.cte.params, ...params] };
  }
  const jsonSubquery = compositeJsonMembership(opts.dialect, tableName, targetKeys, opts.keyTypes);
  // Between the relation's own conditions and the default filter of the model, as DBModel writes them.
  const { [FILTER]: filter, ...where } = opts.conditions ?? {};
  const conditions: ConditionObject = mergeConditions(where, { __raw__: [jsonSubquery, keysOf(opts.dialect, targetKeys)] }, filter === undefined ? undefined : { [FILTER]: filter });
  return compileSelect({
    dialect: opts.dialect,
    tableName,
    select: opts.select,
    conditions,
    group: opts.group,
    order: opts.order,
    cte: opts.cte,
  });
}

/**
 * The MySQL/SQLite composite-membership predicate — the SAME text
 * a declared composite `tupleIn` WHERE emits, so it lives with the other static membership predicates
 * ({@link import('./json-array').tupleInPredicate}) and is consumed here, never re-spelled.
 */
// @implements REL-1-1
function compositeJsonMembership(dialect: Dialect, tableName: string, targetKeys: string[], keyTypes?: readonly string[]): string {
  return tupleInPredicate(dialect, tableName, targetKeys, keyTypes, false, false);
}

// ============================================================================
// Single-key, unlimited.
// ============================================================================

/** The single-key builders' key-column type: the DECLARED SQL type of `targetKey`, when the schema is known. */
// @implements REL-1-1
export interface SingleKeyType {
  /** `values` stands for one key, not a list: there is one parent. */
  readonly one?: boolean;
  /** Types the MySQL key element of the IN-list ({@link import('./json-array').inListPredicate}, #376). */
  keyType?: string;
}

/** The `columnTypes` the single-key IN-list compiles with — the key column's declared type, if known. */
// @implements REL-1-1
function keyColumnTypes(opts: SingleKeyType & { targetKey: string }): Record<string, string> | undefined {
  return opts.keyType === undefined ? undefined : { [opts.targetKey]: opts.keyType };
}

/**
 * `= ANY(?::type[])` (PG) / `IN (?, …)` (MySQL/SQLite) single-key unlimited batch load.
 * Reproduces `batchLoadWithAnyArray` (PG) and `batchLoadWithIn` (others).
 *
 * The key array binds as ONE param on PG (`values` is a single array param); on
 * MySQL/SQLite the original passes the array to `DBConditions` which expands it to
 * `IN (?, ?, …)` with one param per element — reproduced here verbatim.
 */
// @implements REL-1, REL-1-1
export function compileSingleKeyUnlimited(
  opts: RelationCompileBase & SingleKeyType & { targetKey: string; values: unknown[] }
): MakeSQL {
  if (opts.one === true) {
    const key = opts.dialect === 'postgres' ? `${tableOf(opts.tableName).ref}.${opts.targetKey} = ?::${pgKeysType(opts).slice(0, -2)}` : `${opts.targetKey} = ?`;
    return compileSelect({
      dialect: opts.dialect,
      tableName: opts.tableName,
      select: opts.select,
      conditions: mergeConditions({ __raw__: [key, [opts.values]] }, opts.conditions),
      group: opts.group,
      order: opts.order,
      cte: opts.cte,
    });
  }
  if (opts.dialect === 'postgres') {
    const pgType = pgKeysType(opts);
    const conditions: ConditionObject = mergeConditions(
      { __raw__: [pgType === `${BYTES}[]` ? pgAnyBytes(`${tableOf(opts.tableName).ref}.${opts.targetKey}`) : pgAnyOf(`${tableOf(opts.tableName).ref}.${opts.targetKey}`, pgType), [opts.values]] },
      opts.conditions,
    );
    return compileSelect({
      dialect: opts.dialect,
      tableName: opts.tableName,
      select: opts.select,
      conditions,
      group: opts.group,
      order: opts.order,
      cte: opts.cte,
    });
  }
  // MySQL/SQLite: `[targetKey]: values` → the IN-list, AND the conditions (the key set binds first).
  const conditions: ConditionObject = mergeConditions({ [opts.targetKey]: opts.values }, opts.conditions);
  return compileSelect({
    dialect: opts.dialect,
    tableName: opts.tableName,
    select: opts.select,
    conditions,
    columnTypes: keyColumnTypes(opts),
    group: opts.group,
    order: opts.order,
    cte: opts.cte,
  });
}

// ============================================================================
// Single-key, per-parent limit.
// ============================================================================

/**
 * Per-parent-limit single-key batch load: PG `CROSS JOIN LATERAL` (the v1 anchor —
 * NOT the .rs ROW_NUMBER regression); MySQL/SQLite `ROW_NUMBER() OVER (PARTITION BY …)`.
 * It reads the columns of `select`, so that neither another column of the table nor `_lm_rn` is a column of a row. The
 * relations of `DBModel` read by it too: with the QUERY of the model (`cte`), and `keys` of a type the values tell.
 */
// @implements REL-1, REL-1-1, REL-3
export function compileSingleKeyLimited(
  opts: RelationCompileBase & SingleKeyType & Pick<SelectDesc, 'formatter'> & {
    targetKey: string; values: unknown[]; limit: number;
    /** On PostgreSQL, the array of the keys and what it binds. Default: `values`, of the declared type of the column. */
    keys?: { readonly sql: string; readonly params: readonly unknown[] };
    /** On MySQL and SQLite, what is read of the rows that are numbered. Default: `select`. */
    ranked?: string;
  }
): MakeSQL {
  const { cte: query, formatter } = opts;
  if (opts.dialect === 'postgres') {
    const { ref } = tableOf(opts.tableName);
    const keys = opts.keys ?? pgKeyArray(opts.tableName, opts.targetKey, pgKeysType(opts).slice(0, -2), opts.values, query);
    const lateralConditions: ConditionObject = mergeConditions(
      { __raw__: `${ref}.${opts.targetKey} = _keys.key` },
      opts.conditions,
    );
    const inner = compileSelect({
      dialect: opts.dialect,
      tableName: opts.tableName,
      select: opts.select,
      conditions: lateralConditions,
      order: opts.order,
      limit: opts.limit,
      cte: query,
      formatter,
    });
    const sql = `SELECT ${ref}.* FROM unnest(${keys.sql}) AS _keys(key) CROSS JOIN LATERAL (${inner.sql}) ${ref}`;
    return { sql, params: [...keys.params, ...inner.params] };
  }

  // MySQL/SQLite: ROW_NUMBER() CTE.
  const orderBy = opts.order || opts.targetKey;
  const cteConditions: ConditionObject = mergeConditions({ [opts.targetKey]: opts.values }, opts.conditions);
  const cte = compileSelect({
    dialect: opts.dialect,
    tableName: opts.tableName,
    select: `${opts.ranked ?? opts.select ?? '*'}, ROW_NUMBER() OVER (PARTITION BY ${opts.targetKey} ORDER BY ${orderBy}) AS _lm_rn`,
    conditions: cteConditions,
    columnTypes: keyColumnTypes(opts),
    cte: query,
    formatter,
  });
  return compileSelect({
    dialect: opts.dialect,
    tableName: 'ranked',
    select: opts.select,
    conditions: { __raw__: `_lm_rn <= ${pageCountText('LIMIT', opts.limit)}` },
    cte: { name: 'ranked', sql: cte.sql, params: cte.params },
  });
}

// ============================================================================
// Composite-key, per-parent limit — STATIC (length-independent) form (#47 last gap).
// ============================================================================

/**
 * The composite-key batch with a per-parent LIMIT, which takes the keys as {@link compileCompositeKeyStaticUnlimited} does:
 *   - **PG**: `CROSS JOIN LATERAL` over the rows of the keys ({@link pgKeysLateral});
 *   - **MySQL/SQLite**: `ROW_NUMBER() OVER (PARTITION BY <keys> ORDER BY <order>)` over the rows of
 *     {@link compositeJsonMembership}, of which `_lm_rn <= limit` are read.
 */
// @implements REL-1, REL-1-1, REL-2, REL-3
export function compileCompositeKeyStaticLimited(
  opts: CompositeStaticBase & Pick<Parameters<typeof compileSingleKeyLimited>[0], 'ranked'> & { targetKeys: string[]; limit: number },
): MakeSQL {
  const { tableName, targetKeys, limit } = opts;
  if (opts.dialect === 'postgres') {
    const { ref } = tableOf(tableName);
    const lateralConditions: ConditionObject = mergeConditions({ __raw__: pgKeysOfOne(ref, targetKeys) }, opts.conditions);
    const inner = compileSelect({
      dialect: opts.dialect,
      tableName,
      select: opts.select,
      conditions: lateralConditions,
      order: opts.order,
      limit,
      cte: opts.cte,
    });
    const keys = pgKeyArraysOf(opts, targetKeys);
    return { sql: pgKeysLateral(ref, keys.map((key) => key.sql), inner.sql), params: [...keys.flatMap((key) => key.params), ...inner.params] };
  }

  // MySQL/SQLite: the SAME ROW_NUMBER composite CTE + `_lm_rn <= limit` as v1, but with the STATIC
  // JSON-membership WHERE (one JSON array-of-tuples param) in place of v1's `(k1,k2) IN ((?,?),…)`.
  const orderBy = opts.order || targetKeys.join(', ');
  const partitionBy = targetKeys.join(', ');
  const jsonSubquery = compositeJsonMembership(opts.dialect, tableName, targetKeys, opts.keyTypes);
  const cteConditions: ConditionObject = mergeConditions({ __raw__: [jsonSubquery, keysOf(opts.dialect, targetKeys)] }, opts.conditions);
  const cte = compileSelect({
    dialect: opts.dialect,
    tableName,
    select: `${opts.ranked ?? opts.select ?? '*'}, ROW_NUMBER() OVER (PARTITION BY ${partitionBy} ORDER BY ${orderBy}) AS _lm_rn`,
    conditions: cteConditions,
    cte: opts.cte,
  });
  return compileSelect({
    dialect: opts.dialect,
    tableName: 'ranked',
    select: opts.select,
    conditions: { __raw__: `_lm_rn <= ${pageCountText('LIMIT', limit)}` },
    cte: { name: 'ranked', sql: cte.sql, params: cte.params },
  });
}

