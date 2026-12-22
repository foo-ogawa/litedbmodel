/**
 * The element type a PostgreSQL array parameter is given: the declared type of the column, or one that holds
 * every value when the column declares none.
 */

import { DBToken } from '../DBValues';

/**
 * The type names of `pg_catalog` (PostgreSQL 16). `NULL::"<name>"` finds these before a table of that name.
 */
const CATALOG_TYPES = new Set(
  `aclitem any anyarray anycompatible anycompatiblearray anycompatiblemultirange anycompatiblenonarray
  anycompatiblerange anyelement anyenum anymultirange anynonarray anyrange bit bool box bpchar bytea char cid cidr
  circle cstring date datemultirange daterange event_trigger fdw_handler float4 float8 gtsvector index_am_handler
  inet int2 int2vector int4 int4multirange int4range int8 int8multirange int8range internal interval json jsonb
  jsonpath language_handler line lseg macaddr macaddr8 money name numeric nummultirange numrange oid oidvector path
  point polygon record refcursor regclass regcollation regconfig regdictionary regnamespace regoper regoperator
  regproc regprocedure regrole regtype table_am_handler text tid time timestamp timestamptz timetz trigger
  tsm_handler tsmultirange tsquery tsrange tstzmultirange tstzrange tsvector txid_snapshot unknown uuid varbit
  varchar void xid xid8 xml`.split(/\s+/),
);

/**
 * `@column.datetime()` stands for `timestamp` and `timestamptz` alike, and a cast to the wrong one moves the
 * value by the session's time zone. Its values are bound without a cast wherever the column can type them.
 */
export function isDatetime(pgType: string): boolean {
  return pgType === 'timestamp';
}

/** `<ref> = ANY(<array of pgType>)`. */
export function equalsAny(ref: string, pgType: string): string {
  return isDatetime(pgType) ? `${ref} = ANY(?)` : `${ref} = ANY(?::${pgType}[])`;
}

/**
 * The array parameter of an `UNNEST` whose values belong to `table`.`column`. A datetime array has no column to
 * take its type from there, so the never-NULL parameter shares a `COALESCE` with an array of the column's type.
 * The field of a NULL row needs no privilege on the column: a role that may only INSERT can write.
 */
export function unnestParam(pgType: string, table: string, column: string): string {
  if (!isDatetime(pgType)) return `?::${pgType}[]`;
  // Quoted, a table named as an SQL word (`position`) is not one; unquoted names fold to lower case
  const type = /^[^\s".]+$/.test(table) ? `"${table.replace(/[A-Z]/g, (c) => c.toLowerCase())}"` : table;
  return CATALOG_TYPES.has(type.replace(/^"([^"]*)"$/, '$1'))
    ? `COALESCE(?, ARRAY[(SELECT ${column} FROM ${table} LIMIT 0)])`
    : `COALESCE(?, ARRAY[(NULL::${type}).${column}])`;
}

/** The narrowest of int / bigint / numeric that holds every number. */
function numberType(values: readonly unknown[]): string {
  let type = 'int';
  for (const value of values) {
    const n = Number(value);
    if (typeof value !== 'bigint' && !Number.isSafeInteger(n)) return 'numeric';
    if (n < -(2 ** 31) || n >= 2 ** 31) type = 'bigint';
  }
  return type;
}

/** The type of a column that declares none, from all the values bound to it. */
export function inferPgType(values: readonly unknown[]): string {
  const known = values.filter((v) => v !== null && v !== undefined && !(v instanceof DBToken));
  const first = known.find((v) => !Array.isArray(v) || v.some((e) => e !== null && e !== undefined)) ?? known[0];
  if (typeof first === 'number') return numberType(known);
  if (typeof first === 'bigint') return 'bigint';
  if (typeof first === 'boolean') return 'boolean';
  if (first instanceof Date) return 'timestamp';
  if (Array.isArray(first)) {
    const elements = inferPgType(known.flat());
    return elements === 'jsonb' || elements.endsWith('[]') ? 'jsonb' : `${elements}[]`;
  }
  return typeof first === 'object' ? 'jsonb' : 'text';
}
