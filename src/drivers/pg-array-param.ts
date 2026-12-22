/**
 * How a PostgreSQL array parameter gets its element type.
 *
 * `@column.datetime()` does not say whether the column is a `timestamp` or a `timestamptz`, and a cast to
 * the wrong one of the two shifts the value by the session's time zone. So a datetime array takes its type
 * from the COLUMN, as the single value of a `create` / `update` does; every other type is cast as declared.
 */

const DATETIME_ARRAY = 'timestamp[]';

/**
 * The names that `NULL::<name>` reads as a built-in type, never as a table: the types of `pg_catalog`
 * (PostgreSQL 16) and the SQL spellings of them.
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
    'tsvector txid_snapshot unknown uuid varbit varchar void xid xid8 xml ' +
    'bigint boolean character dec decimal float int integer nchar real smallint'
  ).split(' '),
);

/** Whether an unqualified table name is read as a built-in type: folded to lower case unless quoted. */
function namesBuiltInType(table: string): boolean {
  const quoted = /^"((?:[^"]|"")*)"$/.exec(table);
  return BUILT_IN_TYPES.has(quoted ? quoted[1] : table.toLowerCase());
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
  const typed = namesBuiltInType(table) ? `(SELECT ${column} FROM ${table} LIMIT 0)` : `(NULL::${table}).${column}`;
  return `COALESCE(?, ARRAY[${typed}])`;
}
