/**
 * litedbmodel v2 SCP — the decorator METADATA adapter (Phase F-1, epic #74, issue #104).
 *
 * litedbmodel's decorators are metadata-only COLLECTORS: `@column` / `@hasMany` / … record
 * `ColumnMeta` / `RelationMeta` / `TABLE_NAME` on the class (`src/decorators.ts`, via `reflect-metadata`
 * + `_columnMeta` / `_relationMeta`). This module READS that registry and translates it into the SCP-level
 * facts the rest of the stack consumes. It builds NO SQL structure of its own and holds NO authoring vocabulary —
 * the decorator never emits IR, and the adapter never re-implements composition.
 *
 * ## What the adapter translates
 *
 *  1. **Columns** (the one real translation): `@column.*` `ColumnMeta` (the decorator already knows the
 *     type family — bigint / date / boolean / uuid / json / array / …) → the SCP column SoT
 *     ({@link ModelColumns}: the SQL-type token per column, validated by `coltype.ts`). See
 *     {@link deriveModelColumns} + {@link COLUMN_FAMILY_SQL_TYPE}. The typed-read `outType` and the
 *     relation key-array element type both resolve against exactly this SoT.
 *  2. **Relations**: `@hasMany` / `@belongsTo` / `@hasOne` `RelationMeta` → {@link RelationDecl} →
 *     `compileRelationOp` (single + composite keys, per-parent `limit` window + `hardLimit`).
 *
 * READS are NOT compiled here. A read endpoint is DECLARED on the `@behavior` / `@leaf` authoring
 * surface and lowered by `bc generate`; an ad-hoc runtime-shaped query runs the v1 imperative path.
 */

import type { RelationDecl, RelationKind } from './relation';
import { sqlTypeToMaterializeClass, columnTypeResolverFromColumnMap, type ColumnTypeResolver } from './coltype';
import type { DialectName } from './dialect';
import { getColumnMeta, type ColumnMeta, type RelationMeta } from '../decorators';
import type { DBModel } from '../DBModel';
import { orderToString, condsToRecord, type Conds, type OrderSpec } from '../Column';
import { withDefaultFilter, type ConditionObject } from '../DBConditions';
import { getTypeCast } from '../drivers';
import { Unsupported } from './unsupported';
import { selected } from './emit/select';

/**
 * The model's inline typed-column declaration: `table → (column → SQL type token)` — the consumer-inline
 * column-type SoT (bc never infers types; the author annotates them). SQL type tokens are the
 * vocabulary (`INTEGER`/`INT`/`BIGINT`/`REAL`/`DOUBLE`/`DECIMAL(…)`/`TEXT`/`VARCHAR(…)`/`BOOLEAN`/
 * `DATE`/`TIMESTAMP`/`JSON`/`JSONB`/`UUID`/…).
 */
// @implements COL-1, TYPE-1
export type ModelColumns = Readonly<Record<string, Readonly<Record<string, string>>>>;

// ── 1. Column-type mapping (decorator ColumnMeta → the SCP column SQL type) ─────────────────────

/**
 * The decorator's `ColumnMeta.sqlCast` type-family token → the canonical SQL-type token the SCP
 * `static columns` SoT carries (validated by `coltype.ts`). The decorator ALREADY knows the family
 * (the model DECLARED it with a `@column.*` variant — `src/decorators.ts`), so this is a pure token
 * normalization, no inference. `coltype.ts` accepts every RHS here:
 * BOOLEAN/BIGINT/TIMESTAMP/DATE/UUID/JSONB are scalar; the array tokens de-box as `passthrough`
 * (`sqlTypeToMaterializeClass`).
 *
 * The RHS matches the decorator families 1:1:
 *  - `boolean`    → `BOOLEAN`     (`@column.boolean()` / auto `Boolean`)
 *  - `numeric`    → `NUMERIC`     (`@column.decimal()` — read de-box: exact decimal string)
 *  - `bigint`     → `BIGINT`      (`@column.bigint()` / auto `BigInt` — read de-box: exact string)
 *  - `timestamp`  → `TIMESTAMP`   (`@column.datetime()` / auto `Date` — read de-box: TZ string)
 *  - `date`       → `DATE`        (`@column.date()` — read de-box: YYYY-MM-DD string)
 *  - `uuid`       → `UUID`        (`@column.uuid()`)
 *  - `jsonb`      → `JSONB`       (`@column.json()`)
 *  - `text[]` / `int[]` / `bigint[]` / `numeric[]` / `boolean[]` / `timestamp[]` → the array token (`@column.*Array()`)
 */
// @implements COL-1, TYPE-1
export const COLUMN_FAMILY_SQL_TYPE: Readonly<Record<string, string>> = {
  boolean: 'BOOLEAN',
  numeric: 'NUMERIC',
  bigint: 'BIGINT',
  timestamp: 'TIMESTAMP',
  date: 'DATE',
  uuid: 'UUID',
  jsonb: 'JSONB',
  'text[]': 'TEXT[]',
  'int[]': 'INT[]',
  'bigint[]': 'BIGINT[]',
  'numeric[]': 'NUMERIC[]',
  'boolean[]': 'BOOLEAN[]',
  'timestamp[]': 'TIMESTAMP[]',
};

/**
 * ONE column's {@link ColumnMeta} as its SQL-type token: its cast's ({@link COLUMN_FAMILY_SQL_TYPE}), else the token
 * of a family without one (`@column.text()` → `TEXT`). A column that states neither, or a type `coltype.ts` does not know,
 * THROWS (naming the column).
 */
// @implements COL-1, TYPE-1
export function columnSqlType(propKey: string, meta: ColumnMeta): string {
  const sqlType = meta.sqlCast !== undefined ? COLUMN_FAMILY_SQL_TYPE[meta.sqlCast] : meta.baseSqlType;
  if (sqlType === undefined) throw new Unsupported(`the column '${propKey}' states no SQL type${meta.sqlCast === undefined ? '' : ` ('${meta.sqlCast}' is not one)`}: declare it with a family (@column.text(), @column.bigint(), …)`);
  // Validate the produced token is in the vocabulary (throws for an unknown/ambiguous type).
  sqlTypeToMaterializeClass(sqlType);
  return sqlType;
}

/**
 * Derive the SCP `static columns` ({@link ModelColumns}) for a decorated model class from its
 * `@column` `ColumnMeta` registry (the decorator IS the type SoT for v1/v2's decorator surface). The
 * table is the model's `TABLE_NAME` (or the model-name lowercased, matching the decorator's
 * `effectiveTableName`). Each column keys by its DB `columnName` (what a SELECT projects), mapping to
 * its SQL type. A model with no `@column` declarations yields no table entry.
 *
 * This is the ONE real translation in the adapter — the read-path de-box (INT→number / BIGINT→string /
 * DATE→string / BOOLEAN→boolean) and the codegen `outType` both consult exactly this SoT.
 */
// @implements COL-1, COL-5, TYPE-1
export function deriveModelColumns(modelClass: ModelClassLike): ModelColumns {
  const meta = getColumnMeta(modelClass);
  if (meta === undefined || meta.size === 0) return {};
  const table = tableNameOf(modelClass);
  const cols: Record<string, string> = {};
  for (const [propKey, m] of meta) {
    cols[m.columnName] = columnSqlType(propKey, m);
  }
  return { [table]: cols };
}

/** The columns of no type the library casts (`@column.passthrough()`): the column's own type is not known from the declaration. */
// @implements COL-1, CRUD-4-1
export function uncastColumns(modelClass: ModelClassLike): ReadonlySet<string> {
  return new Set([...(getColumnMeta(modelClass)?.values() ?? [])].filter((c) => c.typeCast === undefined).map((c) => c.columnName));
}

/** The decorated model class shape the adapter reads (a `@model`-decorated `DBModel` subclass). */
// @implements MODEL-1, MODEL-3, GEN-6
export interface ModelClassLike {
  readonly name: string;
  readonly TABLE_NAME?: string;
  /**
   * The NAME of the connection (database) this model lives in — `@model(table, { connection })`
   * (`src/decorators.ts`). Absent ⇒ the default connection. See {@link connectionOf}.
   */
  readonly CONNECTION?: string;
  /** The model's default filter — `@model(table, { filter })` (`src/decorators.ts`). See {@link findFilterOf}. */
  readonly FIND_FILTER?: Conds | null;
}

/** The effective table name (v1 `@model` rule): explicit `TABLE_NAME`, else the model name lowercased. */
// @implements MODEL-1
export function tableNameOf(modelClass: ModelClassLike): string {
  return modelClass.TABLE_NAME ?? modelClass.name.toLowerCase();
}

/**
 * The model's default filter (`@model({ filter })` → FIND_FILTER) as condition-object members, its values
 * serialized for `dialect` — what a declared read and a relation batch AND on, as v1's select builder
 * does for every `find`. `undefined` when the model declares none.
 */
// @implements MODEL-3
export function findFilterOf(modelClass: ModelClassLike, dialect: DialectName, qualifier?: string): ConditionObject | undefined {
  const filter = modelClass.FIND_FILTER;
  if (!filter) return undefined;
  return condsToRecord(filter, getTypeCast(dialect), qualifier, modelClass) as ConditionObject;
}

/**
 * The NAME of the connection a model's statements run on — the multi-DB routing key, and the ONE
 * reader of the model's `CONNECTION` static (the twin of {@link tableNameOf}). `undefined` ⇒ the
 * DEFAULT connection, which is what a single-DB deployment always is.
 *
 * The MODEL is the authority, exactly as in v1: a v1 model selects its database by extending a
 * `DBModel.createDBBase(config)` base class whose handler owns the connection, and every statement a
 * model issues goes through THAT handler (`DBModel.getHandler()` → `getDriverType()`). Both codegen
 * consumers derive from here and neither re-derives it:
 *
 *  - an ENDPOINT's statements take their own model's connection (`emit/emitter.ts`);
 *  - a RELATION's batch child fetch takes the TARGET model's ({@link relationDeclOf} →
 *    {@link RelationDecl.connection}), which is v1 `LazyRelation.ts:236`'s
 *    "Use target model's driver type (important for multi-DB scenarios)" — the target's connection
 *    regardless of the parent's, because the child rows live in the target's database.
 */
// @implements GEN-6, MDB-1
export function connectionOf(modelClass: ModelClassLike): string | undefined {
  return modelClass.CONNECTION;
}

/** The fail-closed column-type resolver for a decorated model (its `static columns` SoT), or `undefined` if it has no columns. */
// @implements TYPE-1, COL-1
export function modelColumnResolver(
  modelClass: ModelClassLike,
): ColumnTypeResolver | undefined {
  const columns = deriveModelColumns(modelClass);
  const tables = Object.keys(columns);
  if (tables.length === 0) return undefined;
  const map = new Map<string, Map<string, string>>();
  for (const [t, cols] of Object.entries(columns)) map.set(t, new Map(Object.entries(cols)));
  return columnTypeResolverFromColumnMap(map);
}

// ── 2. Relation declarations (@hasMany / @belongsTo / @hasOne → RelationDecl) ──────────────────

/** The model a relation reads. Of its options no function is run. */
// @implements REL-2
export function relationTargetOf(rel: RelationMeta, resolveTargetModel: (modelName: string) => ModelClassLike): ModelClassLike {
  const { target } = parseKeys(rel.keysFactory());
  return target.modelClass ?? resolveTargetModel(target.modelName);
}

/** The conditions of a relation, as they are now. */
// @implements REL-3
export function relationWhereOf(rel: RelationMeta, target: ModelClassLike, dialect: DialectName): ConditionObject | undefined {
  const where = rel.options?.where?.();
  return !where ? undefined : (condsToRecord(where, getTypeCast(dialect), undefined, target) as ConditionObject);
}

/**
 * Translate ONE {@link RelationMeta} → a {@link RelationDecl} (single or composite key) AND the
 * resolved target model (so a caller can bake the child's de-box materializers from the TARGET
 * model's `static columns` — the relation projects the child's own columns).
 */
// @implements REL-2, REL-3, MODEL-3, GEN-6
export function relationDeclOf(
  rel: RelationMeta,
  resolveTargetModel: (modelName: string) => ModelClassLike,
  dialect: DialectName = 'sqlite',
  given: { readonly where?: ConditionObject; readonly filter?: ConditionObject } = {},
): { decl: RelationDecl; targetModel: ModelClassLike } {
  const parsed = parseKeys(rel.keysFactory());
  const targetModel = relationTargetOf(rel, resolveTargetModel);
  const targetTable = tableNameOf(targetModel);
  const { columns: select, sql: selectText } = selected(undefined, targetModel as unknown as { readonly SELECT_COLUMN: string }, targetProjection(targetModel), dialect);
  const own = rel.options?.order?.() as OrderSpec | undefined;
  // A limit reads the first rows of each parent: the group and the order of the model are not of it, as in DBModel.
  const { group, order } = rel.options?.limit === undefined
    ? (targetModel as unknown as Pick<typeof DBModel, '_arranged'>)._arranged({ order: own }, () => dialect)
    : { group: undefined, order: orderToString(own, () => dialect) };

  // CROSS-DB (V0 R1): the batch child SELECT runs on the TARGET model's connection — v1
  // `LazyRelation.ts:236` loads a relation on `TargetClass.getDriverType()`'s driver, so the target's
  // database is the authority whatever the parent's is. Absent ⇒ the default connection (untagged, the
  // same-DB case every single-DB deployment is).
  const connection = connectionOf(targetModel);
  // The relation's own conditions — its `where`, AND the target model's default filter — as v1
  // `LazyRelation` applies them to every batch (`DBModel` builds the `where` record with the target's
  // type cast; the select builder ANDs the filter as one group). Constants, bound after the key set.
  const conditions = withDefaultFilter(given.where ?? relationWhereOf(rel, targetModel, dialect), given.filter ?? findFilterOf(targetModel, dialect));
  const base = {
    name: rel.propertyKey,
    kind: rel.type as RelationKind,
    targetTable,
    select,
    selectText,
    dialect,
    ...(connection !== undefined ? { connection } : {}),
    ...(group !== undefined ? { group } : {}),
    ...(order !== undefined ? { order } : {}),
    ...(rel.options?.limit !== undefined ? { limit: rel.options.limit } : {}),
    ...(rel.options?.hardLimit !== undefined ? { hardLimit: rel.options.hardLimit } : {}),
    ...(Object.keys(conditions).length > 0 ? { conditions } : {}),
  };
  const decl: RelationDecl = parsed.composite
    ? { ...base, parentKeys: parsed.sourceKeys, targetKeys: parsed.targetKeys }
    : { ...base, parentKey: parsed.sourceKeys[0], targetKey: parsed.targetKeys[0] };
  return { decl, targetModel };
}

// ── internal helpers ───────────────────────────────────────────────────────────────────────────

/** A relation Column marker as the decorator records it (`src/Column.ts`). */
// @implements REL-2
interface RelColumn {
  readonly columnName: string;
  readonly modelName: string;
  readonly modelClass?: ModelClassLike;
}
// @implements REL-2
type RelKeyPair = readonly [RelColumn, RelColumn];

/** Parse the decorator `keysFactory()` result (single pair or composite) into src/target column lists. */
// @implements REL-2
function parseKeys(keys: unknown): {
  composite: boolean;
  sourceKeys: string[];
  targetKeys: string[];
  target: RelColumn;
} {
  const arr = keys as readonly unknown[];
  const composite = Array.isArray(arr[0]);
  if (composite) {
    const pairs = arr as readonly RelKeyPair[];
    return {
      composite: true,
      sourceKeys: pairs.map((p) => p[0].columnName),
      targetKeys: pairs.map((p) => p[1].columnName),
      target: pairs[0][1],
    };
  }
  const [src, tgt] = arr as unknown as RelKeyPair;
  return { composite: false, sourceKeys: [src.columnName], targetKeys: [tgt.columnName], target: tgt };
}

/** The target model's declared columns. */
// @implements GEN-14
function targetProjection(targetModel: ModelClassLike): string[] {
  const meta = getColumnMeta(targetModel);
  if (meta === undefined) return [];
  return Array.from(meta.values()).map((m) => m.columnName);
}
