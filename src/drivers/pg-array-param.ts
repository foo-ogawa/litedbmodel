/**
 * How a PostgreSQL array parameter gets its element type.
 *
 * `@column.datetime()` does not say whether the column is a `timestamp` or a `timestamptz`, and a cast to
 * the wrong one of the two shifts the value by the session's time zone. So a datetime array takes its type
 * from the COLUMN, as the single value of a `create` / `update` does; every other type is cast as declared.
 */

const DATETIME_ARRAY = 'timestamp[]';

/**
 * The names that `NULL::"<name>"` reads as a built-in type, never as a table: the types of `pg_catalog`
 * (PostgreSQL 16).
 */
const BUILT_IN_TYPES: ReadonlySet<string> = new Set(
  (
    'aclitem any anyarray anycompatible anycompatiblearray anycompatiblemultirange anycompatiblenonarray ' +
    'anycompatiblerange anyelement anyenum anymultirange anynonarray anyrange bit bool box bpchar bytea char cid ' +
    'cidr circle cstring date datemultirange daterange event_trigger fdw_handler float4 float8 gtsvector ' +
    'index_am_handler inet int2 int2vector int4 int4multirange int4range int8 int8multirange int8range internal ' +
    'interval json jsonb jsonpath language_handler line lseg macaddr macaddr8 money name numeric nummultirange ' +
    'numrange oid oidvector path point polygon record refcursor regclass regcollation regconfig regdictionary ' +
    'regnamespace regoper regoperator regproc regprocedure regrole regtype table_am_handler text tid time ' +
    'timestamp timestamptz timetz trigger tsm_handler tsmultirange tsquery tsrange tstzmultirange tstzrange ' +
    'tsvector txid_snapshot unknown uuid varbit varchar void xid xid8 xml'
  ).split(' '),
);

/**
 * An unquoted table name, quoted as PostgreSQL folds it: as a type name, a table named `position` or `none`
 * is a syntax error without the quotes. A name with a schema, or quoted already, is left as written.
 */
function quoteTableName(table: string): string {
  return /^[^\s".]+$/.test(table) ? `"${table.replace(/[A-Z]/g, (c) => c.toLowerCase())}"` : table;
}

/** `<ref> = ANY(?)` over an array parameter of `arrayType` (`int[]`, `timestamp[]`, …). */
export function pgAnyOf(ref: string, arrayType: string): string {
  return arrayType === DATETIME_ARRAY ? `${ref} = ANY(?)` : `${ref} = ANY(?::${arrayType})`;
}

/**
 * An array parameter of `arrayType` to `UNNEST`, holding values of `table`.`column`.
 *
 * For a datetime the second argument of `COALESCE` is only there for its type, which PostgreSQL gives to
 * the untyped parameter; the parameter is never NULL. `(NULL::table).column` needs no privilege on the
 * column, so a role that may only INSERT can use it.
 */
export function pgUnnestArray(arrayType: string, table: string, column: string): string {
  if (arrayType !== DATETIME_ARRAY) return `?::${arrayType}`;
  const row = quoteTableName(table);
  const builtIn = row.startsWith('"') && row.endsWith('"') && BUILT_IN_TYPES.has(row.slice(1, -1));
  const typed = builtIn ? `(SELECT ${column} FROM ${table} LIMIT 0)` : `(NULL::${row}).${column}`;
  return `COALESCE(?, ARRAY[${typed}])`;
}

const INT32_MAX = 2147483647;

/** The PostgreSQL type that holds every one of `values`, JS numbers of an undeclared column. */
function pgNumberType(values: readonly unknown[]): string {
  if (!values.every((v) => typeof v === 'bigint' || Number.isSafeInteger(Number(v)))) return 'numeric';
  return values.every((v) => Number(v) >= -INT32_MAX - 1 && Number(v) <= INT32_MAX) ? 'int' : 'bigint';
}

/** The PostgreSQL type of one value, for a column that declares none. */
function pgValueType(value: unknown): string {
  if (typeof value === 'number') return pgNumberType([value]);
  if (typeof value === 'bigint') return 'bigint';
  if (typeof value === 'boolean') return 'boolean';
  if (value instanceof Date) return 'timestamp';
  if (Array.isArray(value)) {
    const element = value.find((v) => v !== null && v !== undefined);
    if (element === undefined) return 'text[]';
    const type = pgValueType(element);
    return type === 'jsonb' || type.endsWith('[]') ? 'jsonb' : `${type}[]`;
  }
  return typeof value === 'object' && value !== null ? 'jsonb' : 'text';
}

/**
 * The PostgreSQL type of a column that declares none, from the values bound to it. One value gives the
 * family; for numbers every value counts, since one fraction or one integer past 32 bits needs a wider type.
 */
export function inferPgType(values: readonly unknown[]): string {
  const present = values.filter((v) => v !== null && v !== undefined);
  if (present.length === 0) return 'text';
  if (typeof present[0] === 'number') return pgNumberType(present);
  const type = pgValueType(present.find((v) => !Array.isArray(v) || v.some((e) => e !== null && e !== undefined)) ?? present[0]);
  if (!['int[]', 'bigint[]', 'numeric[]'].includes(type)) return type;
  return `${pgNumberType(present.flat().filter((v) => v !== null && v !== undefined))}[]`;
}
