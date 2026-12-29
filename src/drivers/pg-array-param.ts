/**
 * How a PostgreSQL array parameter gets its element type.
 *
 * `@column.datetime()` does not say whether the column is a `timestamp` or a `timestamptz`, and a cast to
 * the wrong one of the two shifts the value by the session's time zone. `@column.text()` does not say whether it is a
 * `TEXT`, a `VARCHAR`, a `CHAR(n)` or an `ENUM`: as text, a `CHAR(n)` loses the spaces it is filled with, and an `ENUM`
 * is not comparable. So an array of the two takes its type from the COLUMN, as the single value of a `create` /
 * `update` does; every other type is cast as declared.
 */

// @implements SQL-2, REL-1-1, COND-12
const DATETIME_ARRAY = 'timestamp[]';
// @implements SQL-2, REL-1-1
const TEXT_ARRAY = 'text[]';

/** Whether an array of `arrayType` takes its type from the column its values are of. */
// @implements SQL-2, REL-1-1, COND-12
export function isTypedByColumn(arrayType: string): boolean {
  return arrayType === DATETIME_ARRAY || arrayType === TEXT_ARRAY;
}

/**
 * The names that `NULL::"<name>"` reads as a built-in type, never as a table: the types of `pg_catalog`
 * (PostgreSQL 16).
 */
// @implements SQL-2, REL-1-1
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
 * Whether a single value written to a column is cast to the column's declared type. A datetime, in an array or
 * not, is typed by the column, for the reason above; so is a date, which every form of the value already fits.
 */
// @implements COL-6
export function castsWrittenValue(sqlCast: string | undefined): sqlCast is string {
  return sqlCast !== undefined && sqlCast !== 'timestamp' && sqlCast !== 'date' && sqlCast !== DATETIME_ARRAY;
}

/** Whether a condition casts its value to the column's declared type: every one but a datetime's. */
// @implements COND-12
export function castsConditionValue(sqlCast: string | undefined): sqlCast is string {
  return sqlCast !== undefined && sqlCast !== 'timestamp' && sqlCast !== DATETIME_ARRAY;
}

/** The name PostgreSQL reads an identifier as: folded to lower case unless quoted. `undefined` for a qualified one. */
// @implements SQL-2, REL-1-1
function nameOf(identifier: string): string | undefined {
  if (/^[^\s".]+$/.test(identifier)) return identifier.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const quoted = /^"((?:[^"]|"")*)"$/.exec(identifier);
  return quoted ? quoted[1].replace(/""/g, '"') : undefined;
}

/** An identifier in quotes, so that one named as an SQL word (`position`) is not read as it. */
// @implements SQL-2, REL-1-1
function quoted(identifier: string): string {
  const name = nameOf(identifier);
  return name === undefined ? identifier : `"${name.replace(/"/g, '""')}"`;
}

/** Whether `NULL::<table>` is a value of a built-in type instead of a row of the table. */
// @implements SQL-2, REL-1-1
function namesBuiltInType(table: string): boolean {
  return BUILT_IN_TYPES.has(nameOf(table) ?? '');
}

/** `<ref> = ANY(?)` over an array parameter of `arrayType` (`int[]`, `timestamp[]`, …); `not`: `<ref> <> ALL(?)`. */
// @implements SQL-2, REL-1-1, COND-10-1
export function pgAnyOf(ref: string, arrayType: string, not = false): string {
  return `${ref} ${not ? '<> ALL' : '= ANY'}(?${isTypedByColumn(arrayType) ? '' : `::${arrayType}`})`;
}

/**
 * An array parameter that has the type of `specimen`, an expression of an element of `arrayType`. `COALESCE` gives the
 * untyped parameter the type of its other argument: a NULL parameter is one NULL of datetimes, and no element of text,
 * as with a cast.
 */
// @implements SQL-2, REL-1-1
function arrayTypedAs(arrayType: string, specimen: string): string {
  return arrayType === DATETIME_ARRAY ? `COALESCE(?, ARRAY[${specimen}])` : `COALESCE(?, (ARRAY[${specimen}])[1:0])`;
}

/** An array parameter cast to `arrayType`. */
// @implements SQL-2, REL-1-1
export function pgCastArray(arrayType: string): string {
  return `?::${arrayType}`;
}

/** Every form {@link pgUnnestArray} writes: a cast to `arrayType`, or a parameter typed as `specimen`. */
// @implements SQL-2, SQL-3
export function pgUnnestArrayForms(arrayType: string, specimen: string): string[] {
  return [pgCastArray(arrayType), arrayTypedAs(DATETIME_ARRAY, specimen), arrayTypedAs(TEXT_ARRAY, specimen)];
}

/**
 * An array parameter of `arrayType` to `UNNEST`, holding values of `table`.`column`. A field of a NULL row
 * needs no privilege on the column, so a role that may only INSERT can use it.
 */
// @implements SQL-2, REL-1-1
export function pgUnnestArray(arrayType: string, table: string, column: string): string {
  if (!isTypedByColumn(arrayType)) return pgCastArray(arrayType);
  return arrayTypedAs(arrayType, namesBuiltInType(table) ? `(SELECT ${column} FROM ${table} LIMIT 0)` : `(NULL::${quoted(table)}).${column}`);
}

/**
 * An array parameter of `arrayType` to `UNNEST`, holding values of a `column` of the rows `query` returns, none of
 * which is read. The text holds `query`, so the parameters of `query` follow the array's.
 */
// @implements REL-1-1, QM-1
export function pgArrayOfQuery(arrayType: string, query: string, column: string): string {
  return arrayTypedAs(arrayType, `(SELECT ${column} FROM (${query}) AS _q LIMIT 0)`);
}

/** Whether the type of an array column is a datetime's, which no cast names. */
// @implements SQL-2
export function isDatetimeArray(arrayType: string): boolean {
  return arrayType === DATETIME_ARRAY;
}

/**
 * The value in the JSON text `json`, as the type of `table`.`column`. The row that names the types has
 * every field NULL rather than being NULL: PostgreSQL then takes the fields as valid, where it would refuse the
 * missing value of another column whose domain is NOT NULL.
 */
// @implements SQL-2, REL-1-1
export function pgColumnFromJson(json: string, table: string, column: string): string {
  const row = namesBuiltInType(table) ? `(SELECT _r FROM ${table} AS _r LIMIT 0)` : `ROW((NULL::${quoted(table)}).*)::${quoted(table)}`;
  const key = (nameOf(column) ?? column).replace(/'/g, "''");
  return `(jsonb_populate_record(${row}, jsonb_build_object('${key}', ${json}::jsonb))).${quoted(column)}`;
}

// @implements SQL-2
const INT32_MAX = 2147483647;

/** The PostgreSQL type that holds every one of `values`, JS numbers of an undeclared column. */
// @implements SQL-2
function pgNumberType(values: readonly unknown[]): string {
  if (!values.every((v) => typeof v === 'bigint' || Number.isSafeInteger(Number(v)))) return 'numeric';
  return values.every((v) => Number(v) >= -INT32_MAX - 1 && Number(v) <= INT32_MAX) ? 'int' : 'bigint';
}

/** The PostgreSQL type of one value, for a column that declares none. */
// @implements SQL-2
function pgValueType(value: unknown): string {
  if (typeof value === 'number') return pgNumberType([value]);
  if (typeof value === 'bigint') return 'bigint';
  if (typeof value === 'boolean') return 'boolean';
  if (value instanceof Date) return 'timestamp';
  if (value instanceof Uint8Array) return 'bytea';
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
// @implements SQL-2
export function inferPgType(values: readonly unknown[]): string {
  const present = values.filter((v) => v !== null && v !== undefined);
  if (present.length === 0) return 'text';
  if (typeof present[0] === 'number') return pgNumberType(present);
  const type = pgValueType(present.find((v) => !Array.isArray(v) || v.some((e) => e !== null && e !== undefined)) ?? present[0]);
  if (!['int[]', 'bigint[]', 'numeric[]'].includes(type)) return type;
  return `${pgNumberType(present.flat().filter((v) => v !== null && v !== undefined))}[]`;
}
