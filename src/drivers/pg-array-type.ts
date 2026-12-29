/**
 * The element type a PostgreSQL array parameter is given: the declared type of the column, or one that holds
 * every value when the column declares none.
 */

import { DBToken, listAsValue } from '../DBValues';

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
 * value by the session's time zone. So does a cast of `@column.datetimeArray()`. Their values are bound without
 * a cast wherever the column can type them.
 */
export function isDatetime(pgType: string): boolean {
  return pgType === 'timestamp' || pgType === 'timestamp[]';
}

/** Whether a single written value is cast to the declared type of its column: not a datetime, nor a date. */
export function castsWritten(sqlCast: string | undefined): sqlCast is string {
  return sqlCast !== undefined && sqlCast !== 'date' && !isDatetime(sqlCast);
}

/** The name PostgreSQL reads an identifier as: lower case unless quoted. `undefined` for one with a schema. */
function readName(identifier: string): string | undefined {
  if (/^[^\s".]+$/.test(identifier)) return identifier.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return /^"(?:[^"]|"")*"$/.test(identifier) ? identifier.slice(1, -1).replace(/""/g, '"') : undefined;
}

/** `identifier` in quotes: unquoted, one named as an SQL word (`position`) is a syntax error. */
function inQuotes(identifier: string): string {
  const name = readName(identifier);
  return name === undefined ? identifier : `"${name.replace(/"/g, '""')}"`;
}

/** Whether `NULL::<table>` names a type of the catalog in place of the row type of the table. */
function isCatalogType(table: string): boolean {
  return CATALOG_TYPES.has(readName(table) ?? '');
}

/** `<ref> = ANY(<array of pgType>)`. */
export function equalsAny(ref: string, pgType: string): string {
  return isDatetime(pgType) ? `${ref} = ANY(?)` : `${ref} = ANY(?::${pgType}[])`;
}

/**
 * A never-NULL array parameter, typed by an expression of the element's type: the two share a `COALESCE`.
 */
function arrayLike(element: string): string {
  return `COALESCE(?, ARRAY[${element}])`;
}

/**
 * The array parameter of an `UNNEST` whose values belong to `table`.`column`. A datetime array takes its type
 * from the column. The field of a NULL row needs no privilege on it: a role that may only INSERT can write.
 * The name of a QUERY (`fromQuery`) is no row type, so the column itself is named.
 */
export function unnestParam(pgType: string, table: string, column: string, fromQuery = false): string {
  if (!isDatetime(pgType)) return `?::${pgType}[]`;
  return arrayLike(fromQuery || isCatalogType(table) ? `(SELECT ${column} FROM ${table} LIMIT 0)` : `(NULL::${inQuotes(table)}).${column}`);
}

/**
 * The same for datetimes that belong to a `column` of what `query` returns. No row is read; the values of
 * `query` are bound after the array.
 */
export function unnestDatetimesOf(query: string, column: string): string {
  return arrayLike(`(SELECT ${column} FROM (${query}) AS _q LIMIT 0)`);
}

/**
 * The datetimes of a JSON array text, as the array type of `table`.`column`, which the row type of the table
 * gives. The row holds NULLs instead of being NULL, or PostgreSQL would test the domains of its other columns.
 */
export function datetimesFromJson(json: string, table: string, column: string): string {
  const type = inQuotes(table);
  const row = isCatalogType(table) ? `(SELECT _r FROM ${table} AS _r LIMIT 0)` : `ROW((NULL::${type}).*)::${type}`;
  const key = (readName(column) ?? column).replace(/'/g, "''");
  return `(jsonb_populate_record(${row}, jsonb_build_object('${key}', ${json}::jsonb))).${inQuotes(column)}`;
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

/**
 * The values `column` has in the rows of a statement, as its one array parameter. An array of PostgreSQL holds no
 * lists: `UNNEST` and `ANY` take the elements of one for values of other rows. The lists a column of an array or JSON
 * type holds are text by now.
 */
export function columnParam(column: string, values: unknown[]): unknown[] {
  if (values.some(Array.isArray)) throw listAsValue(column);
  return values;
}
