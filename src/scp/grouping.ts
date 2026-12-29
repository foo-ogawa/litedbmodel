/**
 * litedbmodel v2 SCP — the SHARED relation-grouping core (#141).
 *
 * The ONE implementation of relation key-identity + dedupe + parent grouping, used by BOTH surfaces
 * so there is a single source of truth (no duplicated grouping logic):
 *
 *   - the EAGER graph — the op-independent `pluck` / `group` leaves (`./leaves`), run by bc
 *     `bindBehaviors` (N+1-free: `parents → pluck → executeSQL(WHERE fk = ANY(keys)) → group`);
 *   - the RUNTIME lazy / declarative path — `./relation` `runRelationOp` / `distributeToParent`, the
 *     typed-object lazy prototype getters + declarative `with` (a lazy relation can't be a baked
 *     graph — it fires on property access — so it keeps this grouping at runtime, over the SAME core).
 *
 * Nothing here touches SQL or a driver: it is pure in-memory grouping over already-fetched rows.
 */

/**
 * A NUL separator no scalar `String(v)` contains, so distinct tuples never collide. Spelled as an
 * ESCAPE, the way `go/litedbmodel_runtime/grouping.go` and `php/src/Grouping.php` spell the same byte:
 * a literal NUL in the source makes git treat the whole file as binary, so `git diff` reports only
 * "Binary files differ" and `git grep` only "Binary file matches", and the file stops being reviewable.
 */
const KEY_SEP = '\u0000';

/** One value of a key as text. Bytes are their hexadecimal digits: as UTF-8, bytes of no character are all the same. */
function keyText(v: unknown): string {
  return typeof v === 'object' && v instanceof Uint8Array ? `\\x${Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('hex')}` : String(v);
}

/** The stringified key identity for dedupe/grouping. Single scalar → {@link keyText}; tuple → joined. */
export function keyIdentity(values: readonly unknown[]): string {
  // A single-column key — every hasMany/belongsTo FK — needs no intermediate array: `.map().join()`
  // allocated one per row, per relation level. Two columns concatenate directly. The rendering itself is
  // unchanged, so `1` and `"1"` still collapse exactly as `String(v)` makes them.
  if (values.length === 1) return keyText(values[0]);
  if (values.length === 2) return `${keyText(values[0])}${KEY_SEP}${keyText(values[1])}`;
  return values.map(keyText).join(KEY_SEP);
}

/**
 * The deduped, non-null key TUPLES of `rows` over `keyCols` (insertion order preserved —
 * deterministic). A tuple is dropped if ANY of its key columns is null/undefined (no partial keys);
 * deduped on the stringified tuple identity (so `1` and `"1"` collapse exactly as `String(v)`).
 */
export function dedupeKeyTuples(rows: readonly Record<string, unknown>[], keyCols: readonly string[]): unknown[][] {
  const seen = new Set<string>();
  const out: unknown[][] = [];
  for (const r of rows) {
    const tuple = keyCols.map((c) => r[c]);
    if (tuple.some((v) => v === undefined || v === null)) continue;
    const id = keyIdentity(tuple);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(tuple);
  }
  return out;
}

/** Group `children` by their `fkCols` tuple identity (a null/undefined key drops the child). */
export function groupByKey(
  children: readonly Record<string, unknown>[],
  fkCols: readonly string[],
): Map<string, Record<string, unknown>[]> {
  const byKey = new Map<string, Record<string, unknown>[]>();
  for (const c of children) {
    const tuple = fkCols.map((col) => c[col]);
    if (tuple.some((v) => v === undefined || v === null)) continue;
    const k = keyIdentity(tuple);
    const list = byKey.get(k);
    if (list === undefined) byKey.set(k, [c]);
    else list.push(c);
  }
  return byKey;
}

/**
 * Distribute grouped children onto ONE parent per cardinality: `single === false` (hasMany) → the
 * child list (`[]` when none); `single === true` (belongsTo/hasOne) → the single child (or `null`).
 * Keyed by the parent's `pkCols` tuple identity. `null`/`[]` is the declared cardinality's empty
 * representation, not an ad-hoc default.
 */
export function attachToParent(
  parent: Record<string, unknown>,
  pkCols: readonly string[],
  byKey: Map<string, Record<string, unknown>[]>,
  single: boolean,
): Record<string, unknown>[] | Record<string, unknown> | null {
  const tuple = pkCols.map((c) => parent[c]);
  const rows = tuple.some((v) => v === undefined || v === null) ? undefined : byKey.get(keyIdentity(tuple));
  if (!single) return rows ?? [];
  return rows !== undefined && rows.length > 0 ? rows[0] : null;
}
