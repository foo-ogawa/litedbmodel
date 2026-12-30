/**
 * litedbmodel v2 SCP — read-row de-box type derivation (issues #58/#59).
 *
 * The read-column coverage + de-box SSoT for the op-independent leaf path. It resolves a read's
 * projection ONCE:
 *
 *   - {@link deriveReadRow} — the read ROW `{arr:{obj:{outputKey: <read-de-boxed scalar>}}}` (the
 *     bc `outType` bc's native emitter reads for the typed de-box, #154) PLUS the TS-leaf
 *     `materializers` coercion map. Array columns read as `{arr:<element>}` (the SSoT array split
 *     {@link import('../coltype').arrayElementType}); the element rides the SAME de-box scalar.
 *
 * Fail-closed: an ambiguous/unmappable projection is a HARD ERROR (no-assume, no-fallback)
 * — a `*` projection, a computed column (typed reads only), or an undeclared/unknown-type column
 * THROWS via {@link parseProjectionColumn} + the coltype SSoT; never a boxed/untyped output.
 */

import { sqlTypeToMaterializeClass, isExactNumber, keyArrayElemScalar, arrayElementType, sqlTypeIsNotNull, type MaterializeClass, type ColumnTypeResolver, type PortableType } from '../coltype';
import { Unsupported } from '../unsupported';

/**
 * A parsed `select`-list entry (issue #59). Either a SCHEMA-COLUMN reference (bare / qualified /
 * aliased — resolvable to a declared column type + a driver-row output key) OR a COMPUTED expression
 * (a function / aggregate / literal / cast — no underlying schema column). `*` is neither; it throws
 * (the concrete column list is unknown, so nothing can be typed).
 */
// @implements GEN-14
export type ProjectionEntry =
  | {
      readonly kind: 'column';
      /** The bare column name (qualifier + alias stripped) — what the type resolver is keyed on. */
      readonly underlying: string;
      /** The property name the driver row carries (the alias, else the bare column). */
      readonly outputKey: string;
      /** The qualifier table if the projection was `qual.col` (a JOIN column), else `undefined` — the
       *  column's type resolves against THIS table, not the node's base table. */
      readonly qualifier?: string;
    }
  | { readonly kind: 'computed'; readonly text: string };

/**
 * The SINGLE projection-column parser (issue #59) — shared by BOTH the codegen `outType` derivation
 * and the TS read-path materializer derivation so the two CANNOT diverge (the recurring source of
 * silent-rounding leaks). Classifies ONE `select`-list entry:
 *   - bare `col`                        → `{ kind:'column', underlying:'col', outputKey:'col' }`.
 *   - qualified `t.col`                 → strip qualifier → `underlying:'col', outputKey:'col'`.
 *   - aliased `col AS b` / `t.col AS b` → `underlying:'col', outputKey:'b'` (the driver row key).
 *   - computed `COUNT(*)`, `NOW()`, `x::uuid`, `x+1`, aliased or not → `{ kind:'computed', text }`.
 *   - `*` / `t.*`                       → HARD ERROR (the concrete column list is unknown).
 * A SCHEMA-column entry MUST be typed against the declaration (a caller resolves + fail-closes on an
 * undeclared column → never a silent rounded-i64 leak). A COMPUTED entry has no schema column to
 * round: the read path leaves it raw; the codegen path (which needs every struct field typed) rejects
 * it. This ONE parser guarantees every shape is classified identically for both paths.
 */
// @implements TYPE-1, GEN-14
export function parseProjectionColumn(col: string, table: string, at: string): ProjectionEntry {
  const raw = col.trim();
  if (raw === '*' || raw.endsWith('.*')) {
    throw new Unsupported(
      `outtype: ${at}: SELECT on '${table}' projects '${raw}' (a wildcard). A typed de-box needs the ` +
        `concrete column list to build the row struct + type each column — the row is typed by column. ` +
        `Project explicit columns (no-assume, no-fallback).`,
    );
  }
  // Split off an `AS <alias>` (case-insensitive; alias must be a bare identifier).
  let expr = raw;
  let alias: string | undefined;
  const asMatch = /^(.*?)\s+AS\s+([A-Za-z_][A-Za-z0-9_]*)$/i.exec(raw);
  if (asMatch !== null) {
    expr = asMatch[1].trim();
    alias = asMatch[2];
  }
  // A bare or qualified column reference — `col` or `qual.col` (identifiers only) — is a SCHEMA
  // column. The qualifier (if present) names the column's OWNER table (a JOIN column), against which
  // its type resolves; without a qualifier the column belongs to the node's base table.
  const refMatch = /^(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*)$/.exec(expr);
  if (refMatch !== null) {
    const qualifier = refMatch[1];
    const underlying = refMatch[2];
    return { kind: 'column', underlying, outputKey: alias ?? underlying, ...(qualifier !== undefined ? { qualifier } : {}) };
  }
  // Anything else (a function call `f(x)`, an aggregate `COUNT(*)`, a cast `x::uuid`, arithmetic, a
  // literal) is a COMPUTED expression — no underlying schema column, so it cannot round an i64. The
  // read path leaves it raw; the codegen path rejects it (it needs a concrete field type).
  return { kind: 'computed', text: raw };
}


/** The read row TYPE (SSoT) + its TS-leaf coercion map — two projections of ONE column resolution. */
// @implements TYPE-1, COL-2
export interface ReadRow {
  /** The read row `{arr:{obj:{outputKey: readScalar}}}` — the SINGLE row-type representation (#141). */
  readonly outType: PortableType;
  /** `outputKey → MaterializeClass` (non-passthrough only) — the TS-leaf coercion derived from the SAME row. */
  readonly materializers: Record<string, MaterializeClass>;
  /** The output keys of the exact-number (DECIMAL / NUMERIC) columns, whose read scalar is a string. */
  readonly decimals: readonly string[];
}

/**
 * Derive the read ROW from a projection (#141 SSoT + #59 op-builder guard). Resolves each projected
 * column ONCE via the SHARED {@link parseProjectionColumn} + the coltype SSoT, producing BOTH:
 *   - `outType` — `{arr:{obj:{outputKey: keyArrayElemScalar(sqlType)}}}`, the READ-DE-BOXED scalar
 *     (int32→`float`(number) / BIGINT→`string` / BOOLEAN→`bool` / DATE→`string` / text/uuid→`string`).
 *     This is the ONE row-type representation: bc's native emitter reads it for the typed de-box
 *     (#154), and it is the conform target the TS leaf coercion below produces.
 *   - `materializers` — the TS-leaf coercion map ({@link sqlTypeToMaterializeClass}); the leaf coerces
 *     each driver cell (BIGINT→exact string / DATE→string / BOOLEAN→boolean) so the row MATCHES `outType`
 *     before bc conforms it (bc conform VALIDATES, does not coerce). Derived from the SAME resolution as
 *     `outType`, so the coerced JS form always equals the declared read scalar — no second row type.
 * This IS the #59 read-column coverage guard: `*`/`t.*` throws (unknown column list), an undeclared
 * column or unknown SQL type throws. A COMPUTED projection (`COUNT(*)`, cast, literal) is left RAW
 * (omitted from BOTH) — #59: "the read path leaves it raw".
 */
// @implements TYPE-1, GEN-14, GEN-16, COL-2, COL-9
export function deriveReadRow(
  table: string,
  projection: readonly string[],
  resolveColumnType: ColumnTypeResolver,
  at: string,
): ReadRow {
  const obj: Record<string, PortableType> = {};
  const materializers: Record<string, MaterializeClass> = {};
  const decimals: string[] = [];
  for (const col of projection) {
    const entry = parseProjectionColumn(col, table, at); // throws on `*` / `t.*`
    if (entry.kind === 'computed') continue; // computed column: read raw (no de-box / no typed field), #59
    const { underlying, outputKey, qualifier } = entry;
    const owner = qualifier ?? table;
    const sqlType = resolveColumnType(owner, underlying); // undeclared → throw
    // A read cell is nullable UNLESS `static columns` declares the column `NOT NULL` — a driver column
    // may be NULL, so the read scalar rides under `opt` (bc conforms `null`/absent OR the de-boxed
    // scalar). A `NOT NULL` column is non-null by SQL contract → the raw scalar (no `opt`), so a
    // RETURNING primary key can be consumed in a value position (a `.map` param) without an
    // optional-narrowing coalesce (nullability — the SSoT is the declared column constraint).
    // Array-aware (F2 #105): a projected ARRAY column reads as a `{arr:<de-boxed element>}` list (the
    // driver hands over a JS array; the whole value is passthrough — see `sqlTypeToMaterializeClass`),
    // a scalar column as its read-de-boxed scalar. SSoT array split ({@link arrayElementType}); the
    // element rides the SAME `keyArrayElemScalar` de-box as a scalar column (throws on unknown type).
    const element = arrayElementType(sqlType);
    const scalar: PortableType = element !== null ? { arr: keyArrayElemScalar(element) } : keyArrayElemScalar(sqlType);
    obj[outputKey] = sqlTypeIsNotNull(sqlType) ? scalar : { opt: scalar };
    const klass = sqlTypeToMaterializeClass(sqlType);
    if (klass !== 'passthrough') materializers[outputKey] = klass; // omit passthrough (no-op coercion)
    if (isExactNumber(sqlType)) decimals.push(outputKey);
  }
  return { outType: { arr: { obj } }, materializers, decimals };
}

