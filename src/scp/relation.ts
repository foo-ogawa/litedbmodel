/**
 * litedbmodel v2 SCP — Read relations: the pre-compiled batch op (WS4, #24; makeSQL re-expression,
 * epic #43/#45 Phase B).
 *
 * Relations are NOT SQL JOINs by default. They are the staged-batch
 * query-composition + object-assembly shape v1's `LazyRelation` uses: collect the parent key
 * set of a result page, run ONE batched child SELECT keyed by the deduped parent keys, then
 * distribute the child rows back to their parents. One batched query per relation edge, NEVER
 * one-per-parent (no N+1).
 *
 * ## The relation op is a STATIC makeSQL artifact (design #45)
 *
 * A {@link RelationOp} is compiled ONCE from a model {@link RelationDecl} into a STATIC
 * `makeSQL` batch SELECT via the makeSQL relation builders (`./makesql/compile-relation`) —
 * byte-identical to the ORIGINAL `LazyRelation` SQL for PostgreSQL (`= ANY(?::type[])`,
 * `CROSS JOIN LATERAL`, `UNNEST`), the single-JSON-param form for SQLite (`json_each`), and for
 * MySQL `IN` a part that is written for each key at the call. The number of the keys is no part of the text, so `op.sql` is fixed and value-independent. The emitter of
 * `bc generate` bakes it into the generated child fetch.
 */

import { assembleMakeSQL, type MakeSQL } from './makesql/makesql';
import type { Dialect } from './makesql/handler';
import { BYTES, isTextType, pgElementType, sqlTypeToMaterializeClass, type ColumnTypeResolver } from './coltype';
import { parseProjectionColumn } from './makesql/outtype';
import type { RelationGuard } from './limit-config';
import {
  compileSingleKeyUnlimited,
  compileSingleKeyLimited,
  compileCompositeKeyStaticUnlimited,
  compileCompositeKeyStaticLimited,
  isKeySet,
  PLACEHOLDER_KEYS,
} from './makesql/compile-relation';
import { compileSelect, pageCountText } from './makesql/compile-select';
import { numberedKeys } from './makesql/json-array';
import { tableOf } from '../drivers/types';
import type { ConditionObject } from '../DBConditions';
import { Unsupported } from './unsupported';

/** A read relation cardinality (v1 parity). `belongsTo`/`hasOne` are single; `hasMany` many. */
// @implements REL-2
export type RelationKind = 'belongsTo' | 'hasMany' | 'hasOne';

/**
 * A model's read-relation declaration (the authored/decorated relation metadata).
 * Mirrors v1's `@belongsTo`/`@hasMany`/`@hasOne` config (source/target key + optional
 * per-parent order/limit), reduced to the fields the batch SQL needs.
 */
// @implements REL-2, REL-3, LIMIT-1
export interface RelationDecl {
  /** Relation name (the property attached on the parent object). */
  readonly name: string;
  /** Cardinality. */
  readonly kind: RelationKind;
  /** The child (target) table name. */
  readonly targetTable: string;
  /** The query of a QUERY model, whose table is a CTE of the statement. */
  readonly query?: { readonly sql: string; readonly params: unknown[] };
  /** One parent is read, and the key is a value, not a list: of a relation with one key column and no `limit`. */
  readonly one?: boolean;
  /** The key columns of the target that hold bytes, which the declared type of a `passthrough()` column does not say. */
  readonly bytes?: readonly string[];
  /** Child columns to project. */
  readonly select: readonly string[];
  /** The SELECT list the statement writes, when it is not `select` joined: the model's `select`, or `*` (GEN-14). */
  readonly selectText?: string;
  /** The PARENT column whose value is the batch key (single-key relations). */
  readonly parentKey?: string;
  /** The CHILD column matched against the parent key (single-key relations). */
  readonly targetKey?: string;
  /**
   * COMPOSITE-key relations (#47 item 1): the ORDERED parent columns whose tuple is the batch key.
   * Mutually exclusive with {@link parentKey}. Pairs positionally with {@link targetKeys}.
   */
  readonly parentKeys?: readonly string[];
  /** COMPOSITE-key relations: the ORDERED child columns matched against the parent-key tuple. */
  readonly targetKeys?: readonly string[];
  /** GROUP BY body: that of the target model, of a relation without a {@link limit}. */
  readonly group?: string;
  /** Optional per-parent ORDER BY body (dialect-neutral text). */
  readonly order?: string;
  /** Optional per-parent row limit (`hasMany` only). */
  readonly limit?: number;
  /**
   * Per-relation hard-limit override (v1 `@hasMany({ hardLimit })`): the batch-total cap for THIS relation; `null` and
   * `undefined` ⇒ none. `hasMany` only (a single-cardinality relation fetches at most one child per parent). A relation with an
   * intrinsic per-parent {@link limit} window skips the batch-total check regardless (its fanout is
   * already bounded).
   */
  readonly hardLimit?: number | null;
  /** The target SQL dialect the batch SELECT is compiled for (default `'sqlite'`). */
  readonly dialect?: Dialect;
  /**
   * CHAINED relations (nested `with`, e.g. users→posts→comments): the relations declared ON THIS
   * relation's CHILD rows — a grandchild batch keyed by this relation's own result rows (level ≥ 3).
   * Each is a normal {@link RelationDecl} whose parent is THIS relation's target table. The batch stays
   * N+1-free per level (one query per depth): a per-language codegen lowers the chain as a batched map
   * off the parent relation's node. Absent
   * for a leaf (2-level) relation — additive, so existing single-level relations are byte-unchanged.
   */
  readonly childRelations?: readonly RelationDecl[];
  /**
   * CROSS-DB relations (V0 R1): the NAME of the connection the batch SELECT must execute against —
   * the TARGET model's DB, which may differ from the parent's (v1 `LazyRelation.ts:236` runs a
   * relation on `TargetClass.getDriverType()`'s driver/connection). Derived from the target model by
   * {@link import('./decorator-adapter').relationDeclOf}. Absent ⇒ the DEFAULT connection (the
   * same-DB case, which is every single-DB deployment). The SQL is v1-identical either way; the tag
   * only ROUTES the statement — a per-language runtime with a connection registry picks the pooled
   * driver by name.
   */
  readonly connection?: string;
  /**
   * The relation's own CONDITIONS: the relation's `where` (`@hasMany(…, { where })`) AND the target
   * model's default filter (`@model({ filter })`) — v1 `LazyRelation` applies both to every batch it
   * loads. Constant values (they come from the declaration, not the request): they are among
   * {@link RelationOp.params}. Absent ⇒ the key membership alone (byte-unchanged).
   */
  readonly conditions?: ConditionObject;
}

/**
 * A pre-compiled relation batch op. Pure JSON — it carries the STATIC batch SELECT
 * `sql` and what it binds, plus the grouping metadata
 * needed to distribute child rows to parents. No functions, no reduced IR.
 */
// @implements REL-1, REL-1-1, LIMIT-1
export interface RelationOp {
  readonly name: string;
  readonly kind: RelationKind;
  /** Parent column supplying the batch key values (dedup key) — single-key relations. */
  readonly parentKey?: string;
  /** Child column the batch groups rows by (matches the parent key) — single-key relations. */
  readonly targetKey?: string;
  /**
   * COMPOSITE-key relations (#47 item 1): the ORDERED parent columns whose tuple is the dedup key.
   * Present iff the op is composite (mutually exclusive with {@link parentKey}).
   */
  readonly parentKeys?: readonly string[];
  /** COMPOSITE-key relations: the ORDERED child columns the batch groups rows by (the key tuple). */
  readonly targetKeys?: readonly string[];
  /** Of a key with bytes: which of its columns hold them. The statements take these in hex. */
  readonly bytes?: readonly boolean[];
  /** The target SQL dialect the batch SELECT text is compiled for. */
  readonly dialect: Dialect;
  /**
   * CROSS-DB relations (V0 R1): the connection NAME the batch executes against (the TARGET model's
   * DB — v1 `LazyRelation` parity). Present iff the target model declares one; absent ⇒ the DEFAULT
   * connection. The SQL text and `dialect`-driven placeholder/bind are already correct for the target;
   * the name only ROUTES the statement, and it reaches the router as the
   * {@link import('./exec-context').StatementIntent}'s `db`, through the child fetch's `db` control field
   * ({@link import('./leaf-transport')._ExecOptions}) the emitter bakes. The registry that resolves
   * the name is the ctx's ({@link import('./connection-routing').ConnectionRegistry}); an unresolvable
   * name is LOUD, never a silent same-DB fallback.
   */
  readonly connection?: string;
  /**
   * The batched child SELECT as STATIC makeSQL text, of which the number of the parent keys is no part: they bind as one
   * list, or on PostgreSQL as one for each column of a composite key. Where they are among the params, {@link params} tells.
   */
  readonly sql: string;
  /**
   * Of a relation whose key has a text: the statement that asks the database which rows of the target have a key it takes for
   * equal to one of a list, as `_lm_n`, the number of the key from 1, and the key columns of the row. A text is equal to
   * others by the collation or the type (`CHAR`) of its column. It binds the {@link KeyPlace} of the keys as {@link sql} does.
   */
  readonly equal?: { readonly sql: string; readonly params: readonly unknown[] };
  /** What {@link sql} binds, in its order: the values of the query and the conditions of the relation, and the {@link KeyPlace} of the keys. */
  readonly params: readonly unknown[];
  /**
   * The child (target) table + projected columns (issue #59) — carried for diagnostics, as the basis
   * of the compile-time column check, and as the capped relation's IDENTITY in {@link relationGuard}.
   * Both are ALWAYS set: {@link compileRelationOp} is the only constructor of a `RelationOp` and it
   * copies them from the decl's own required fields. They were once typed optional, which is what let
   * the emitter grow a "no target table ⇒ omit `model`" branch that could not run — and would have
   * emitted a module `bc generate` rejects if it had (#208).
   */
  readonly targetTable: string;
  readonly select: readonly string[];
  /**
   * CHAINED relations (nested `with`): the COMPILED grandchild relation ops keyed off THIS relation's
   * child rows (level ≥ 3). Present iff the decl carried {@link RelationDecl.childRelations}. A codegen
   * lowering injects each as a batched map off this relation's node (N+1-free per level). Additive — absent
   * for leaf relations.
   */
  readonly childRelations?: readonly RelationOp[];
  /**
   * Hard-limit runaway cap (Phase E-2, epic #74; v1 `_selectForRelation` `hasManyHardLimit`): the
   * effective per-batch row cap RESOLVED at compile (per-relation override → global). When the batch
   * fetches MORE than this TOTAL, {@link import('./errors').LimitExceededError} is raised
   * (`context: 'relation'`; the batch reads `LIMIT cap + 1`) — by the `executeSQL` leaf, where the emitter bakes
   * this cap into the child fetch's `guard` port (the raw child rows are only visible there, before `group`).
   * The leaf reads it as {@link relationGuard} and checks it with `assertRelationHardLimit`.
   * Absent ⇒ no check (disabled, or a relation
   * with an intrinsic per-parent `limit` window whose fanout is already bounded).
   */
  readonly hardLimit?: number;
}

/**
 * Compile ONE {@link RelationDecl} into a STATIC {@link RelationOp} via the makeSQL relation
 * builders. The batch query selects the child rows whose {@link RelationDecl.targetKey} is in
 * the deduped parent-key set. PG stays byte-identical to v1's `LazyRelation`; SQLite uses
 * the single-JSON-param server-side form, MySQL a parameter for each key. A `hasMany` with `limit` compiles to the per-parent
 * LATERAL (PG) / ROW_NUMBER (MySQL·SQLite) form. The SQL text is FIXED (the number of
 * the keys is no part of it), so it needs no per-input recompile.
 */
// @implements REL-1, REL-1-1, REL-3, LIMIT-1
export function compileRelationOp(decl: RelationDecl, resolveColumnType?: ColumnTypeResolver): RelationOp {
  if (decl.kind !== 'hasMany' && decl.limit !== undefined) {
    throw new Unsupported(`relation '${decl.name}': a per-parent 'limit' is only valid for hasMany (got ${decl.kind})`);
  }
  if (decl.limit !== undefined && (!Number.isInteger(decl.limit) || decl.limit < 0)) {
    throw new Unsupported(`relation '${decl.name}': per-parent limit must be a non-negative integer (got ${String(decl.limit)})`);
  }
  if (decl.limit !== undefined && decl.order === undefined) {
    throw new Unsupported(
      `relation '${decl.name}': a per-parent 'limit' requires an explicit 'order' (the per-parent window needs a deterministic ordering to decide which ${decl.limit} rows each parent keeps)`,
    );
  }
  const dialect: Dialect = decl.dialect ?? 'sqlite';
  const composite = isCompositeDecl(decl);
  const { sql: batch, params } = compiledBatchSql(decl, dialect, resolveColumnType);
  // CROSS-DB (V0 R1): carry the target connection tag ONLY when set (a same-DB relation stays
  // untagged, so existing bundles are byte-unchanged — the field is additive/optional).
  const conn = decl.connection !== undefined ? { connection: decl.connection } : {};
  // Fail closed at compile on a child column with no declared type, using the SHARED `parseProjectionColumn` + the
  // SINGLE column-type resolver — the SAME resolution the primary read uses (no separate bare-regex pass). Every
  // projection shape (bare / qualified `t.col` / aliased `col AS b`) resolves + fail-closes identically; a `*` /
  // undeclared column / unknown SQL type THROWS.
  if (resolveColumnType !== undefined) {
    const at = `relation '${decl.name}'`;
    for (const c of decl.select) {
      const entry = parseProjectionColumn(c, decl.targetTable, at); // `*`/computed → throw
      if (entry.kind === 'computed') continue; // a relation child rarely projects computed; leave raw
      sqlTypeToMaterializeClass(resolveColumnType(entry.qualifier ?? decl.targetTable, entry.underlying)); // undeclared / unknown → throw
    }
  }
  // CHAINED relations (nested `with`): compile each grandchild relation recursively, inheriting THIS
  // relation's dialect. The SAME single compiler — a child is just another RelationDecl whose parent is
  // this relation's target rows; no separate nested-relation path. Absent ⇒ a leaf (byte-unchanged).
  const childRelations =
    decl.childRelations !== undefined && decl.childRelations.length > 0
      ? decl.childRelations.map((c) => compileRelationOp({ ...c, dialect: c.dialect ?? dialect }, resolveColumnType))
      : undefined;
  const target = {
    targetTable: decl.targetTable,
    select: [...decl.select],
    ...(childRelations !== undefined ? { childRelations } : {}),
  };
  // Hard-limit runaway cap (Phase E-2, epic #74; v1 `_selectForRelation`): resolve the effective
  // batch-total cap ONCE at compile (per-relation override → global) and bake it onto the op as a
  // plain number the native ports read. Only a `hasMany` is capped (single-cardinality fetches ≤1
  // child per parent). A relation with an INTRINSIC per-parent `limit` window SKIPS the check — its
  // fanout is already bounded per parent (v1 raw-SQL-with-LIMIT skip). `null` (per-relation or global)
  // ⇒ disabled ⇒ the field is omitted (op stays byte-unchanged for the uncapped path).
  const effectiveHardLimit =
    decl.kind === 'hasMany' && decl.limit === undefined ? decl.hardLimit ?? null : null;
  const guard = effectiveHardLimit !== null ? { hardLimit: effectiveHardLimit } : {};
  const equal = equalKeysSql(decl, dialect, resolveColumnType);
  const alike = { ...(equal === undefined ? {} : { equal }), ...(decl.bytes === undefined ? {} : { bytes: (decl.targetKeys ?? [decl.targetKey as string]).map((c) => decl.bytes!.includes(c)) }) };
  // One row more than the cap is enough to see that it is exceeded, as a capped `find` reads.
  const sql = effectiveHardLimit !== null ? `${batch} LIMIT ${pageCountText('LIMIT', effectiveHardLimit + 1)}` : batch;
  if (composite) {
    return {
      name: decl.name,
      kind: decl.kind,
      parentKeys: [...(decl.parentKeys as readonly string[])],
      targetKeys: [...(decl.targetKeys as readonly string[])],
      dialect,
      ...conn,
      sql,
      params,
      ...target,
      ...guard,
      ...alike,
    };
  }
  return {
    name: decl.name,
    kind: decl.kind,
    parentKey: decl.parentKey,
    targetKey: decl.targetKey,
    dialect,
    ...conn,
    sql,
    params,
    ...target,
    ...guard,
    ...alike,
  };
}

/**
 * A relation decl is COMPOSITE iff it carries `parentKeys`/`targetKeys` arrays. Validates the two
 * are present together, equal-length (paired positionally), and non-empty; and that the single-key
 * `parentKey`/`targetKey` are NOT also set (mutually exclusive). Single-key iff both arrays absent.
 */
// @implements REL-2
function isCompositeDecl(decl: RelationDecl): boolean {
  const hasArrays = decl.parentKeys !== undefined || decl.targetKeys !== undefined;
  if (!hasArrays) {
    if (decl.parentKey === undefined || decl.targetKey === undefined) {
      throw new Unsupported(`relation '${decl.name}': a single-key relation requires 'parentKey' and 'targetKey'`);
    }
    return false;
  }
  if (decl.parentKeys === undefined || decl.targetKeys === undefined) {
    throw new Unsupported(`relation '${decl.name}': a composite-key relation requires BOTH 'parentKeys' and 'targetKeys'`);
  }
  if (decl.parentKeys.length === 0 || decl.parentKeys.length !== decl.targetKeys.length) {
    throw new Unsupported(`relation '${decl.name}': 'parentKeys' and 'targetKeys' must be non-empty and equal-length (got ${decl.parentKeys.length} vs ${decl.targetKeys.length})`);
  }
  if (decl.parentKey !== undefined || decl.targetKey !== undefined) {
    throw new Unsupported(`relation '${decl.name}': cannot mix single-key ('parentKey'/'targetKey') with composite ('parentKeys'/'targetKeys')`);
  }
  return true;
}

/**
 * The DECLARED type of each COMPOSITE key column — the CHILD column's, since the child column is the one
 * the key is compared against. The composite builders derive each dialect's key typing from it
 * (`compile-relation` `keyTypes`): the PG key-row casts and the MySQL key elements (#376).
 *
 * A composite PG batch cannot be compiled without them (the key rows come out of JSON as `text` and
 * `int = text` fails at plan time), so a missing resolver there is a LOUD compile error, never a silent
 * `text` fallback. Elsewhere a missing resolver leaves the keys untyped (the exact JSON comparison).
 */
// @implements REL-1-1
function keyTypesOf(decl: RelationDecl, dialect: Dialect, targetKeys: readonly string[], resolveColumnType?: ColumnTypeResolver): readonly string[] | undefined {
  if (resolveColumnType === undefined) {
    if (dialect !== 'postgres') return undefined;
    throw new Error(
      `relation '${decl.name}': a COMPOSITE-key relation on postgres needs the target model's column types ` +
        `(keys ${targetKeys.join(', ')} on '${decl.targetTable}') — pass a ColumnTypeResolver to compileRelationOp`,
    );
  }
  return targetKeys.map((k) => keyTypeOf(decl, k, resolveColumnType)!);
}

/** The type of the key column `column` of the target: the declared one, and {@link BYTES} of one that holds bytes. */
// @implements REL-1-1, GEN-12-5
const keyTypeOf = (decl: RelationDecl, column: string, resolveColumnType?: ColumnTypeResolver): string | undefined => (decl.bytes?.includes(column) ? BYTES : resolveColumnType?.(decl.targetTable, column));

/**
 * Compile the STATIC batch SELECT text: the makeSQL relation builder emits complete tuned SQL
 * of which the number of the keys is no part. It is compiled with a placeholder in place of the keys, whose places the
 * generated module binds the real ones at ({@link KeyPlace}).
 */
// @implements REL-1, REL-1-1, REL-3
function compiledBatchSql(decl: RelationDecl, dialect: Dialect, resolveColumnType?: ColumnTypeResolver): { sql: string; params: unknown[] } {
  if (decl.parentKeys !== undefined) {
    const targetKeys = [...(decl.targetKeys as readonly string[])];
    const compositeBase = {
      dialect,
      tableName: decl.targetTable,
      select: decl.selectText ?? decl.select.join(', '),
      group: decl.group,
      order: decl.order,
      targetKeys,
      keyTypes: keyTypesOf(decl, dialect, targetKeys, resolveColumnType),
      cte: cteOf(decl),
      ...(decl.conditions !== undefined ? { conditions: decl.conditions } : {}),
    };
    const node =
      decl.limit !== undefined
        ? compileCompositeKeyStaticLimited({ ...compositeBase, ranked: rankedOf(decl), limit: decl.limit })
        : compileCompositeKeyStaticUnlimited(compositeBase);
    return withKeyPlaces(decl, dialect, assembleMakeSQL(node));
  }
  // A one-element placeholder key set fixes the SQL text (it is
  // value-length-independent). The concrete keys are bound at execute time.
  // The target key COLUMN's DECLARED type types the key on every dialect (the same schema-derived
  // source the composite path uses, `keyTypesOf`). The PG `= ANY(?::<T>[])` element type must NOT be
  // inferred at render from a bound value: the value's type differs by language, which broke
  // cross-language byte-identity. The column is the authority: an integer column is bc's `int` (i64),
  // so the cast is `bigint[]` — PG compares int4 against int8 without complaint, and never the #43
  // `text[]`. On MySQL it types the key element of the IN-list (#376), which is untyped without a resolver.
  const keyType = keyTypeOf(decl, decl.targetKey as string, resolveColumnType);
  const pgKeyCast = dialect === 'postgres' && keyType !== undefined ? (keyType === BYTES ? BYTES : pgElementType(keyType)) : undefined;
  const base = {
    dialect,
    tableName: decl.targetTable,
    select: decl.selectText ?? decl.select.join(', '),
    group: decl.group,
    order: decl.order,
    targetKey: decl.targetKey as string,
    values: PLACEHOLDER_KEYS,
    cte: cteOf(decl),
    one: decl.one,
    ...(decl.conditions !== undefined ? { conditions: decl.conditions } : {}),
    ...(keyType !== undefined ? { keyType } : {}),
    ...(pgKeyCast !== undefined ? { sqlCastMap: new Map([[decl.targetKey as string, pgKeyCast]]) } : {}),
  };
  const node: MakeSQL =
    decl.limit !== undefined
      ? compileSingleKeyLimited({ ...base, ranked: rankedOf(decl), limit: decl.limit })
      : compileSingleKeyUnlimited(base);
  return withKeyPlaces(decl, dialect, assembleMakeSQL(node));
}

/** What is read of the rows that are numbered for a limit: every column where the target selects by a text, which may be of any of them. */
// @implements REL-3
const rankedOf = (decl: RelationDecl): string | undefined => (decl.selectText === undefined ? undefined : '*');

/**
 * The statement that asks which rows of `tableName` have in `columns` a key the database takes for equal to one of a list
 * (`keys`: the params the list is bound as): the number of the key from 1, as `number`, and the key of the row, as `names`.
 */
// @implements REL-1, REL-1-1
export function equalKeysSelect({ dialect, tableName, columns, types, cte, keys, number, names }: {
  readonly dialect: Dialect;
  readonly tableName: string;
  readonly columns: readonly string[];
  readonly types: readonly (string | undefined)[];
  readonly cte: { name: string; sql: string; params: unknown[] } | undefined;
  readonly keys: unknown[];
  readonly number: string;
  readonly names: readonly string[];
}): MakeSQL {
  const from = numberedKeys(dialect, tableName, columns, types, cte !== undefined);
  const { ref } = tableOf(tableName);
  // Any number of rows may have a key: each way it is written is told once, whatever the column takes it for.
  const written = columns.map((c, i) => (isTextType(dialect, types[i]) ? { select: `MIN(${ref}.${c})`, group: asWritten(dialect, `${ref}.${c}`) } : { select: `${ref}.${c}`, group: `${ref}.${c}` }));
  return compileSelect({
    dialect, tableName, cte,
    select: [`${from.number} AS ${number}`, ...written.map((w, i) => `${w.select} AS ${names[i]}`)].join(', '),
    join: `JOIN ${from.from} ON ${from.on}`, joinParams: keys,
    group: [from.number, ...written.map((w) => w.group)].join(', '),
  });
}

/** The text of `column` as one that is another when it is written in another way: the collation of the column is not of it. */
// @implements REL-1
const asWritten = (dialect: Dialect, column: string): string =>
  ({ postgres: `${column}::text COLLATE "C"`, mysql: `CAST(${column} AS BINARY)`, sqlite: `${column} COLLATE BINARY` })[dialect];

/** {@link RelationOp.equal} of a relation, none when no column of its key is declared a text. */
// @implements REL-1, REL-1-1
function equalKeysSql(decl: RelationDecl, dialect: Dialect, resolveColumnType?: ColumnTypeResolver): { sql: string; params: unknown[] } | undefined {
  const columns = decl.targetKeys ?? [decl.targetKey as string];
  const types = columns.map((c) => keyTypeOf(decl, c, resolveColumnType));
  if (!types.some((type) => isTextType(dialect, type))) return undefined;
  const keys = dialect === 'sqlite' ? [PLACEHOLDER_KEYS] : columns.map(() => PLACEHOLDER_KEYS);
  return withKeyPlaces(decl, dialect, assembleMakeSQL(equalKeysSelect({ dialect, tableName: decl.targetTable, columns, types, cte: cteOf(decl), keys, number: '_lm_n', names: columns })));
}

/** The place of a key list among the params of a relation's statement: of the `column`th column, where each has a list. */
// @implements REL-1-1
export class KeyPlace {
  constructor(readonly column: number) {}
}

// @implements QM-1
const cteOf = ({ targetTable, query }: RelationDecl): { name: string; sql: string; params: unknown[] } | undefined => (query === undefined ? undefined : { name: targetTable, ...query });

/** The text of an assembled batch, and its params with the places of the keys: one, but one for each composite key on PostgreSQL. */
// @implements REL-1-1, REL-3
function withKeyPlaces(decl: RelationDecl, dialect: Dialect, { sql, params }: { sql: string; params: unknown[] }): { sql: string; params: unknown[] } {
  const columns = dialect === 'sqlite' ? 1 : (decl.targetKeys?.length ?? 1);
  let places = 0;
  // The keys of one column may be taken more than once.
  const placed = params.map((param) => (isKeySet(param) ? new KeyPlace(places++ % columns) : param));
  if (columns === 1 ? places === 0 : places !== columns) throw new Error(`relation '${decl.name}': the batch binds the key set ${places} times`);
  return { sql, params: placed };
}

/** The ordered PARENT key columns of an op (single-key → 1-element list; composite → the tuple). */
// @implements REL-2
export function parentKeyCols(op: RelationOp): readonly string[] {
  return op.parentKeys ?? [op.parentKey as string];
}

/** The ordered CHILD key columns of an op (single-key → 1-element list; composite → the tuple). */
// @implements REL-2
export function targetKeyCols(op: RelationOp): readonly string[] {
  return op.targetKeys ?? [op.targetKey as string];
}

/**
 * The op's RELATION RUNAWAY GUARD, or `null` when it baked none (disabled, or an intrinsic per-parent
 * `limit` window whose fanout is already bounded). The ONE projection of a compiled op onto the
 * {@link RelationGuard} record, which the emitter bakes into the generated child fetch's `guard` port so the leaf
 * enforces the resolved cap. Nothing downstream re-derives it.
 *
 * TOTAL in `model`: a compiled op always carries its {@link RelationOp.targetTable}, so this side of
 * the cap never produces the "unknown model" case. Only the WIRE side does — the port is `opt(string)`
 * and {@link import('./leaves').leafHandlers}' reader still has to accept a `null` — which is why the
 * return type is narrower than {@link RelationGuard} itself: the emitter must be able to spell `model`
 * with NO branch (a branch that omits the key emits a module `bc generate` rejects, #208).
 */
// @implements LIMIT-1, GEN-10
export function relationGuard(op: RelationOp): (RelationGuard & { readonly model: string }) | null {
  if (op.hardLimit === undefined) return null;
  return { limit: op.hardLimit, model: op.targetTable, relation: op.name };
}

