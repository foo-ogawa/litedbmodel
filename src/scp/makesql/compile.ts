/**
 * litedbmodel v2 SCP — the COMPILE step (build time, TS). Emits the tuned dialect SQL
 * TEXT for every surface as `makeSQL` port bundles, by REUSING the ORIGINAL tuned
 * builders (`DBConditions`/`DBValues`, `LazyRelationContext`, `Postgres/Mysql/Sqlite
 * SqlBuilder`, `DBModel.buildSelectSQL` + single INSERT/UPDATE/DELETE). Because each
 * bundle's `sql`/`params` come from driving the original, the assembled + rendered
 * output is byte-identical to what the original library sends over the wire.
 *
 * There is NO abstract IR here and NO reduced form. The produced artifact is ONLY
 * `makeSQL` port bundles (`{ sql, params, skip? }`) — SQL structure (`= ANY`,
 * `CROSS JOIN LATERAL`, `UNNEST`, cast, subquery, batch shapes) is TEXT inside `sql`.
 *
 * The three dialects share this compile: PG compiled text is the anchor and stays
 * byte-identical to v1 (`= ANY(?::t[])` / `UNNEST` / LATERAL). The array surfaces of SQLite and
 * the batch surfaces of MySQL/SQLite INTENTIONALLY DEVIATE from v1 (epic #43/#45): instead of v1's
 * N-placeholder `IN (?, …)` / multi-VALUES / `VALUES ROW` / `CASE WHEN`, they emit a
 * SINGLE JSON param expanded server-side (`JSON_TABLE` / `json_each`; see
 * `json-array.ts` / `json-batch.ts`). Result parity with v1 is proven on real MySQL 8 +
 * SQLite (`test/scp/json-array-parity.test.ts`). Everything else stays v1 byte-match.
 */

import { DBConditions, type ConditionObject } from '../../DBConditions';
import type { SqlCastFormatter } from '../../DBValues';
import type { MakeSQL } from './makesql';
import { listFormatter, type ColumnTypes } from './json-array';
import type { Dialect } from './handler';

// ============================================================================
// Per-dialect cast formatter (drives DBConditions/DBValues casting text).
// PG applies `?::type`; MySQL/SQLite leave the placeholder unchanged (dialect-gated —
// the .rs bug of leaking `::uuid` to MySQL/SQLite is NOT reproduced; v1's dialect-aware
// SqlCastFormatter is the anchor).
// ============================================================================

/** How `dialect` writes a condition's casts and lists. `columnTypes` are the declared types of the columns it names, `joined` is that of `listFormatter`. */
// @implements SQL-2, COND-8
export function formatterFor(dialect: Dialect, table?: string, columnTypes?: ColumnTypes, fromQuery?: boolean, joined?: boolean): SqlCastFormatter {
  return listFormatter(dialect, table, columnTypes, fromQuery, undefined, joined);
}

// ============================================================================
// WHERE / conditions / values — compiled by the ORIGINAL DBConditions.
// ============================================================================

/**
 * Compile a WHERE clause (bare, without the `WHERE` keyword) from a condition object
 * to a `makeSQL` bundle. The text + params come STRAIGHT from the original
 * `DBConditions.compile(params, formatter)`, so every construct it supports —
 * eq/ne/cmp (custom-op key), IN-list, empty-IN (`1 = 0`), IS NULL, IS NOT NULL
 * (`dbNotNull`), boolean literal (`= TRUE`), LIKE/ILIKE/BETWEEN (custom-op/raw),
 * IN/NOT IN subquery (`DBSubquery`), EXISTS/NOT EXISTS (`DBExists`), correlated
 * parentRef, raw (`__raw__`), AND/OR grouping with parens (`__or__` / nested
 * DBConditions), cast (`dbCast`/`dbCastIn`, dialect-gated), immediate inline
 * (`dbImmediate`/`dbRaw`), dynamic (`dbDynamic`), tuple/composite IN (`dbTupleIn`) —
 * is reproduced byte-for-byte.
 *
 * Empty clause → `{ sql: '', params: [] }` (the original returns `''` when no part is
 * present; folded here into an empty bundle so composition drops it). `columnTypes` (declared column
 * types) types a MySQL IN-list element ({@link import('./json-array').inListPredicate}).
 */
// @implements COND-1, COND-3, COND-5, COND-8
export function compileWhere(conditions: ConditionObject, dialect: Dialect, columnTypes?: ColumnTypes, table?: string, fromQuery?: boolean): MakeSQL {
  const params: unknown[] = [];
  const core = new DBConditions(conditions).compile(params, formatterFor(dialect, table, columnTypes, fromQuery));
  return { sql: core, params };
}

