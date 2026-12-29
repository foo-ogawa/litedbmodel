/**
 * litedbmodel v2 SCP — the SHARED relation-grouping core (#141).
 *
 * The ONE implementation of relation key-identity + dedupe + parent grouping, used by the `distinct` / `attach` leaves
 * (`./leaves`) a generated module runs (N+1-free: `parents → distinct → query(WHERE fk = ANY(keys)) → attach`) and by the
 * lazy loading of `DBModel` (`../LazyRelation`).
 *
 * Nothing here touches SQL or a driver: it is pure in-memory grouping over already-fetched rows.
 */

import { isExactNumber, normalizeSqlTypeToken } from './coltype';
import type { Dialect } from './makesql/handler';

/**
 * A NUL separator no scalar `String(v)` contains, so distinct tuples never collide. Spelled as an
 * ESCAPE, the way `go/litedbmodel_runtime/grouping.go` and `php/src/Grouping.php` spell the same byte:
 * a literal NUL in the source makes git treat the whole file as binary, so `git diff` reports only
 * "Binary files differ" and `git grep` only "Binary file matches", and the file stops being reviewable.
 */
// @implements REL-1
const KEY_SEP = '\u0000';

/** What a key column's value — or a composite key — is in a `Map`. */
// @implements REL-1
export type KeyIdentity = string | number | bigint;

/**
 * One key column's value as a `Map` key: two values are one key exactly when `String` prints them alike. A driver may
 * hand an integer column back as a number, a bigint or text, so an integer in any of them is the number (past the safe
 * range, the bigint); `"01"` stays the text it is.
 */
// @implements REL-1
function keyCell(v: unknown): KeyIdentity {
  switch (typeof v) {
    case 'bigint': {
      const n = Number(v);
      return Number.isSafeInteger(n) ? n : v;
    }
    case 'number':
      if (Number.isSafeInteger(v)) return v;
      return Number.isInteger(v) && Math.abs(v) < 1e21 ? BigInt(v) : String(v);
    case 'string': {
      if (!/^-?\d+$/.test(v)) return v;
      const n = Number(v);
      if (Number.isSafeInteger(n)) return String(n) === v ? n : v;
      const big = BigInt(v);
      return String(big) === v ? big : v;
    }
    default:
      // The text of bytes (UTF-8) is the same for different ones: their hex, after KEY_SEP, which no text holds. The
      // text of a `Date` has no milliseconds: its time value, after KEY_SEP and `t`, which no hex starts with.
      if (v instanceof Uint8Array) return KEY_SEP + Buffer.from(v).toString('hex');
      return v instanceof Date ? KEY_SEP + 't' + v.getTime() : String(v);
  }
}

/**
 * How two texts of a key that the database takes for one are made one text: `fraction`, a DECIMAL or a time, which its
 * column writes with a number of digits of its own (`1.5`, `1.50`).
 */
// @implements REL-1
export type KeyForm = 'fraction';

/** The {@link KeyForm} of two key columns by the types they are declared with, of the parent and of the child. */
// @implements REL-1
export function keyForm(dialect: Dialect, parent: string | undefined, child: string | undefined): KeyForm | undefined {
  const of = (type: string | undefined): KeyForm | undefined => {
    if (type === undefined || dialect === 'sqlite') return undefined; // a text there is one with itself only, and a number has one text
    if (isExactNumber(type)) return 'fraction';
    // PostgreSQL writes a time in one way
    return dialect === 'mysql' && /^(timestamp|timestamptz|datetime|time)$/.test(normalizeSqlTypeToken(type).toLowerCase()) ? 'fraction' : undefined;
  };
  return of(parent) === of(child) ? of(parent) : undefined;
}

/** The `fractionKey` leaf: `text` without the zeros after the digits of its fraction, nor the point when none is left. */
// @implements REL-1
export const fractionKey = (text: string): string => text.replace(/\.(\d*?)0+(?!\d)/, (_, digits: string) => (digits === '' ? '' : `.${digits}`));

/** The values of a key, each in the form of its column. */
// @implements REL-1
export const inForms = (values: readonly unknown[], forms: readonly (KeyForm | undefined)[]): readonly unknown[] =>
  forms.every((form) => form === undefined) ? values : values.map((v, i) => (forms[i] === undefined || typeof v !== 'string' ? v : fractionKey(v)));

/** The key identity of a key's values: a single one as {@link keyCell} has it, a composite one printed and joined. */
// @implements REL-1
export function keyIdentity(values: readonly unknown[]): KeyIdentity {
  return values.length === 1 ? keyCell(values[0]) : values.map((v) => String(v instanceof Uint8Array || v instanceof Date ? keyCell(v) : v)).join(KEY_SEP);
}

/** In the place of a column: the row is the value itself. */
const SELF = Symbol('litedbmodel.self');
type KeyCols = readonly (string | typeof SELF)[];

function cellOf(row: unknown, col: string | typeof SELF): unknown {
  return col === SELF ? row : (row as Record<string, unknown>)[col];
}

/** The rows of a level, by key: the `Map` of the first key column's values has one of the next column's for each, and so on. */
// @implements REL-1
class ByKey<T> {
  private readonly first = new Map<KeyIdentity, unknown>();

  /** What is held for the key of `row` over `cols`; `undefined` too when ANY of them is null/undefined (no partial keys). */
  // @implements REL-1
  get(row: unknown, cols: KeyCols): T | undefined {
    let at: unknown = this.first;
    for (let i = 0; i < cols.length; i++) {
      const v = cellOf(row, cols[i]);
      if (at === undefined || v === undefined || v === null) return undefined;
      at = (at as Map<KeyIdentity, unknown>).get(keyCell(v));
    }
    return at as T | undefined;
  }

  /** Hold `value` for the key of `row`, when nothing is held for it yet. @returns What is held, as {@link get} has it. */
  // @implements REL-1
  hold(row: unknown, cols: KeyCols, value: T): T | undefined {
    let at = this.first;
    for (let i = 0; i < cols.length; i++) {
      const v = cellOf(row, cols[i]);
      if (v === undefined || v === null) return undefined;
      const cell = keyCell(v);
      let next = at.get(cell);
      if (next === undefined) at.set(cell, (next = i === cols.length - 1 ? value : new Map<KeyIdentity, unknown>()));
      if (i === cols.length - 1) return next as T;
      at = next as Map<KeyIdentity, unknown>;
    }
    return undefined;
  }
}

/**
 * The deduped, non-null keys of `rows` over `keyCols`, in the order they appear: the column's values, or for a composite
 * key a list of tuples. A key is dropped if ANY of its columns is null/undefined (no partial keys).
 */
// @implements REL-1
export function dedupeKeys(rows: readonly Record<string, unknown>[], keyCols: readonly string[]): unknown[] {
  const placeOf = new ByKey<number>();
  const out: unknown[] = [];
  const only = keyCols.length === 1 ? keyCols[0] : undefined;
  for (const r of rows) {
    if (placeOf.hold(r, keyCols, out.length) === out.length) out.push(only !== undefined ? r[only] : keyCols.map((c) => r[c]));
  }
  return out;
}

/** A composite key given as one value: a pair, whose `b` may be another. */
export interface PairKey {
  readonly a: unknown;
  readonly b: unknown;
}

function isPair(v: unknown): v is PairKey {
  return typeof v === 'object' && v !== null && 'a' in v && 'b' in v;
}

/** The values of a composite key, in the order of its columns. */
export function tupleOf({ a, b }: PairKey): unknown[] {
  return isPair(b) ? [a, ...tupleOf(b)] : [a, b];
}

/** Keys given as values, each one or a {@link PairKey}, as rows of the columns `cols`. They are of one type. */
function rowsOfKeys(keys: readonly unknown[]): { readonly rows: readonly unknown[]; readonly cols: KeyCols } {
  const first = keys.find((k) => k !== null && k !== undefined);
  if (!isPair(first)) return { rows: keys, cols: [SELF] };
  if (!isPair(first.b)) return { rows: keys, cols: ['a', 'b'] };
  return { rows: keys.map((k) => (isPair(k) ? tupleOf(k) : null)), cols: tupleOf(first).map((_, i) => String(i)) };
}

/** The keys, each once, without null, in the order they appear. */
// @implements REL-1
export function distinctKeys<K>(keys: readonly (K | null | undefined)[]): K[] {
  const { rows, cols } = rowsOfKeys(keys);
  const placeOf = new ByKey<number>();
  const out: K[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (rows[i] != null && placeOf.hold(rows[i], cols, out.length) === out.length) out.push(keys[i] as K);
  }
  return out;
}

/** The children of each key of `keys`; `childKeys` has the key of each child. Parents of one key share one list. */
// @implements REL-1
export function childrenOf<C>(keys: readonly unknown[], children: readonly C[], childKeys: readonly unknown[]): (C[] | undefined)[] {
  const byKey = new ByKey<C[]>();
  const of = rowsOfKeys(childKeys);
  for (let i = 0; i < children.length; i++) {
    const key = of.rows[i];
    if (key == null) continue;
    const list = byKey.get(key, of.cols);
    if (list === undefined) byKey.hold(key, of.cols, [children[i]]);
    else list.push(children[i]);
  }
  const { rows, cols } = rowsOfKeys(keys);
  return rows.map((key) => (key == null ? undefined : byKey.get(key, cols)));
}

/** The identity of a key as the functions below are given it: a value, a {@link PairKey}, or a tuple. */
const idOf = (key: unknown): KeyIdentity | undefined => (key === null || key === undefined ? undefined : keyIdentity(Array.isArray(key) ? key : isPair(key) ? tupleOf(key) : [key]));

/**
 * The keys of `keys` to ask the database about, which of its keys are equal to them: all, when a child has a key that is
 * written as none of them is; else, with `always`, those without a child, unless the database gave none at all; else none.
 */
// @implements REL-1
export function keysToMatch<K>(keys: readonly K[], childKeys: readonly unknown[], always: boolean): readonly K[] {
  const ids = keys.map(idOf);
  const known = new Set(ids);
  const met = new Set<KeyIdentity | undefined>();
  for (const key of childKeys) {
    const id = idOf(key);
    if (id === undefined) continue;
    if (!known.has(id)) return keys;
    met.add(id);
  }
  return always && met.size > 0 ? keys.filter((_, i) => !met.has(ids[i])) : [];
}

/**
 * The `children` in their order, each as `b` with its key as `a`, and once more with every other key of `asked` the database
 * takes for equal to that. One without a key is of none. `equal` has the number of the key in `asked`, from 1, and the key of a child.
 */
// @implements REL-1
export function withEqualKeys<C>(children: readonly C[], childKeys: readonly unknown[], asked: readonly unknown[], equal: readonly PairKey[]): { readonly a: unknown; readonly b: C }[] {
  const more = new Map<KeyIdentity | undefined, Set<unknown>>();
  for (const { a, b } of equal) {
    const [id, key] = [idOf(b), asked[Number(a) - 1]];
    if (idOf(key) === id) continue;
    const keys = more.get(id);
    if (keys === undefined) more.set(id, new Set([key]));
    else keys.add(key);
  }
  return children.flatMap((child, i) => (childKeys[i] === null || childKeys[i] === undefined) ? [] : [{ a: childKeys[i], b: child }, ...[...(more.get(idOf(childKeys[i])) ?? [])].map((key) => ({ a: key, b: child }))]);
}
