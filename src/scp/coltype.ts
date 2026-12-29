/**
 * litedbmodel v2 型システム（SCP アーキ spec §4.1）: SQL 型 → bc outType スカラの正規変換。
 *
 * litedbmodel は SQL バックエンド consumer なので **SQL 型を型の SoT** とする（TS の `number` は
 * INTEGER/REAL を区別できないため型の権威にしない）。typed codegen（bc typed-raw 脱box）の `outType`
 * 注記はこの変換で決まる。**曖昧/未知は error（no-assume・no-fallback）** — 既定値へ潰さない。
 *
 * 返すのは bc の scalar 型名（`typed.ts` の scalar union `"string"|"int"|"float"|"bool"|"null"`）。
 * 行/リレーションの構造型（`obj`/`arr`/`opt`）は列型ではなくクエリ由来なので本変換の対象外。
 */

/** bc typed outType のスカラ型（bc 0.3.0 の portable notation と一致；date 型は無い）。 */
export type BcScalar = 'string' | 'int' | 'float' | 'bool' | 'null';

/**
 * SQL 型トークンを基底型名へ正規化する SSoT（`sqlTypeToBcScalar` / `sqlTypeToMaterializeClass` が共有）。
 * 括弧のサイズ/精度と、型判定に無関係な列修飾（`UNSIGNED`/`ZEROFILL`/`PRECISION` と NULL 可否
 * `NOT NULL`/`NULL`）を落として基底型名だけを残す。NULL 可否は {@link sqlTypeIsNotNull} が別に読む
 * （型スカラと直交する — nullability は outType の `opt` ラップの有無、基底スカラではない）。
 */
export function normalizeSqlTypeToken(sqlType: string): string {
  return sqlType
    .trim()
    .toUpperCase()
    .replace(/\(.*\)/, '')
    .replace(/\b(UNSIGNED|ZEROFILL|PRECISION|NOT\s+NULL|NULL)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 宣言された SQL 型が `NOT NULL` 制約を持つか（`static columns` は列制約を型トークンに書ける）。
 * `true` の列は読み出しセルが非 null 確定 → 読み outType は `opt` ラップ無しの生スカラ（RETURNING の
 * 主キーのような非 null 値を value 位置で消費できる — spec §4.1 の nullability）。既定（無指定）は
 * nullable（ドライバ列は NULL を返し得る）。
 */
export function sqlTypeIsNotNull(sqlType: string): boolean {
  return /\bNOT\s+NULL\b/i.test(sqlType);
}

/** The SQL type of a column whose decorator states none (`@column.number()`): its values are any numbers, not integers only. */
export const UNCAST_SQL_TYPE = 'INTEGER';

/**
 * SQL 型（DDL のトークン。`DECIMAL(10,2)` 等の括弧やサイズは無視）→ bc outType スカラ。
 * spec §4.1 の正規表に一致。未知/曖昧は throw（fail-closed）。
 */
export function sqlTypeToBcScalar(sqlType: string): BcScalar {
  const t = normalizeSqlTypeToken(sqlType);
  switch (t) {
    // int は既定 64bit(i64)。INTEGER も BIGINT も int（bigint を別型にしない — サイズ制限は列制約で表現）。
    // PostgreSQL の SERIAL/SERIAL4/BIGSERIAL/SERIAL8/SMALLSERIAL/SERIAL2（auto-increment 疑似型）も
    // 基底は整数（int4 / int8）で、read 型は plain integer。
    case 'INTEGER':
    case 'INT':
    case 'BIGINT':
    case 'SMALLINT':
    case 'TINYINT':
    case 'MEDIUMINT':
    case 'INT2':
    case 'INT4':
    case 'INT8':
    case 'SERIAL':
    case 'SERIAL4':
    case 'BIGSERIAL':
    case 'SERIAL8':
    case 'SMALLSERIAL':
    case 'SERIAL2':
      return 'int';
    // int と real は明確に分離。
    case 'REAL':
    case 'FLOAT':
    case 'DOUBLE':
    case 'FLOAT4':
    case 'FLOAT8':
      return 'float';
    // decimal は精度保持のため文字列表現。
    case 'DECIMAL':
    case 'NUMERIC':
    case 'MONEY':
      return 'string';
    case 'TEXT':
    case 'VARCHAR':
    case 'CHAR':
    case 'CHARACTER':
    case 'CHARACTER VARYING':
    case 'CLOB':
    case 'UUID':
      return 'string';
    case 'BOOLEAN':
    case 'BOOL':
      return 'bool';
    // date/timestamp は一旦 string（spec §4.1 owner 決定）。bc に date scalar が無く（behavior-contracts#84
    // は defer）、DB は行ごとに別 TZ を保存しないので、文字列表現で往復させる。将来 bc date 型導入時に最適化。
    case 'DATE':
    case 'TIMESTAMP':
    case 'TIMESTAMPTZ':
    case 'DATETIME':
    case 'TIME':
      return 'string';
    // JSON 列の表現は JSON テキスト＝文字列（TS のみ利便で object へ de/serialize。列を typed obj 化しない）。
    case 'JSON':
    case 'JSONB':
      return 'string';
    default:
      throw new Error(
        `litedbmodel type system (spec §4.1): no bc outType mapping for SQL type '${sqlType}' ` +
          `(normalized '${t}'). Add it to the §4.1 table or fix the column — ambiguous/unknown types ` +
          `are a hard error (no-assume, no-fallback), never defaulted.`,
      );
  }
}

/**
 * The TS read-path MATERIALIZATION class for a SQL column (issue #59, owner-approved
 * type-honoring de-box). The bc `outType` scalar (`int`/`float`/`string`/`bool`) is the PORTABLE
 * type the native codegen materializes; but on the TS/driver read path we additionally split the
 * `int` scalar by SQL WIDTH and coerce `date`/`bool` to their exact JS form, because a JS `number`
 * cannot hold an i64 and the drivers otherwise return a JS `Date` / `0|1` that violate the
 * declared `string`/`bool` outType. A materialization class is:
 *
 *   - `'int32'`  — 32-bit int family (INT/INTEGER/SMALLINT/TINYINT/MEDIUMINT/INT2/INT4). Its full
 *                  range fits in a JS `number` exactly, so it materializes to `number` (fast,
 *                  arith/JSON-friendly). This is the UNCHANGED, already-correct behavior.
 *   - `'int64'`  — 64-bit int (BIGINT/INT8). Exceeds `Number.MAX_SAFE_INTEGER`, so a JS `number`
 *                  would round it. Materializes to a value-preserving decimal STRING (e.g.
 *                  `"9223372036854775807"`) — EXACT and JSON-safe (a JS `bigint` throws in
 *                  `JSON.stringify`, so string is the JSON-friendly exact form, mirroring the
 *                  decimal→string / date→string mappings). This is the ONLY int class whose JS
 *                  type changes (#59 fix).
 *   - `'date'`   — DATE/TIMESTAMP/TIMESTAMPTZ/DATETIME/TIME. The bc outType is `string`; drivers
 *                  return a JS `Date` (TZ-shifted). Materializes to a TZ-attached STRING (the
 *                  driver's textual form), honoring the `string` outType (#59 fix; overrides the
 *                  old v2 "date→JS Date on TS" mapping).
 *   - `'bool'`   — BOOLEAN/BOOL. Drivers may return `0`/`1`; materializes to a JS `boolean`.
 *   - `'passthrough'` — every other class (float, text, decimal-as-string, json, uuid): the driver
 *                  value already matches the outType, so no coercion.
 */
/**
 * The JS form a read cell is coerced to. `int` is ONE class, not two: behavior-contracts' value model
 * has a single integer type (`int` = a JS `bigint`, checked i64 — `ts/src/canonical.ts`,
 * `ts/src/behavior.ts`), and this library declares INTEGER *and* BIGINT to it as that same `int`
 * ({@link sqlTypeToBcScalar}). Splitting the read by width and handing back a JS `number` for the
 * narrow one and a decimal STRING for the wide one contradicted the type this library had already
 * declared, and undid what the drivers do: they are configured to return every integer as a BigInt
 * (`configurePgDeboxTypeParsers`, `mysqlDeboxPoolOptions`, better-sqlite3 `safeIntegers`).
 */
export type MaterializeClass = 'int' | 'date' | 'bool' | 'passthrough';

/**
 * Derive the TS read-path {@link MaterializeClass} for a SQL type (spec §4.1 owner de-box). Uses
 * the SAME normalization + closed-set discipline as {@link sqlTypeToBcScalar} (unknown ⇒ throw),
 * so a column that types for the bc scalar also types for materialization (and vice-versa). The
 * `int` covers every integer width (bc has one integer type); `date`/`bool` get their own class;
 * everything else is `passthrough`.
 */
export function arrayElementType(sqlType: string): string | null {
  const m = /^(.+?)\s*\[\s*\]$/.exec(normalizeSqlTypeToken(sqlType));
  return m === null ? null : m[1].trim();
}

export function sqlTypeToMaterializeClass(sqlType: string): MaterializeClass {
  const t = normalizeSqlTypeToken(sqlType);
  // An ARRAY column (`TEXT[]` / `INT[]` / `NUMERIC[]` / `BOOLEAN[]` / `TIMESTAMP[]` / …) de-boxes as
  // `passthrough`: the driver's own array typeCast already parses the wire form into a JS array whose
  // ELEMENTS match the declared element outType, so the read path leaves the value unchanged (no
  // per-cell coercion — a scalar materialize class does not apply to a whole list). The element base
  // type is still validated (an unknown element type on a DECLARED array column is a hard error too).
  const element = arrayElementType(t);
  if (element !== null) {
    sqlTypeToMaterializeClass(element); // validate the element base type (throws if unknown)
    return 'passthrough';
  }
  switch (t) {
    // Integer family. The PostgreSQL SERIAL types are the same integers under an auto-increment
    // default (SERIAL/SERIAL4=int4, SMALLSERIAL/SERIAL2=int2, BIGSERIAL/SERIAL8=int8).
    case 'INTEGER':
    case 'INT':
    case 'SMALLINT':
    case 'TINYINT':
    case 'MEDIUMINT':
    case 'INT2':
    case 'INT4':
    case 'SERIAL':
    case 'SERIAL4':
    case 'SMALLSERIAL':
    case 'SERIAL2':
    case 'BIGINT':
    case 'INT8':
    case 'BIGSERIAL':
    case 'SERIAL8':
      // Every width is bc's one `int`. The declared SQL type still carries the width — it is a column
      // CONSTRAINT, not a separate read type ({@link sqlTypeToBcScalar}: "bigint を別型にしない").
      return 'int';
    case 'BOOLEAN':
    case 'BOOL':
      return 'bool';
    case 'DATE':
    case 'TIMESTAMP':
    case 'TIMESTAMPTZ':
    case 'DATETIME':
    case 'TIME':
      return 'date';
    // float / decimal(→string) / text / json / uuid — driver value already matches the outType.
    case 'REAL':
    case 'FLOAT':
    case 'DOUBLE':
    case 'FLOAT4':
    case 'FLOAT8':
    case 'DECIMAL':
    case 'NUMERIC':
    case 'MONEY':
    case 'TEXT':
    case 'VARCHAR':
    case 'CHAR':
    case 'CHARACTER':
    case 'CHARACTER VARYING':
    case 'CLOB':
    case 'UUID':
    case 'JSON':
    case 'JSONB':
      return 'passthrough';
    default:
      throw new Error(
        `litedbmodel type system (spec §4.1): no materialization class for SQL type '${sqlType}' ` +
          `(normalized '${t}'). Add it to the §4.1 table or fix the column — ambiguous/unknown types ` +
          `are a hard error (no-assume, no-fallback), never defaulted.`,
      );
  }
}

/**
 * The bc scalar of a de-boxed READ KEY value — the element type a relation key-array (`pluck` → `.as`)
 * carries when it is bound to `= ANY($1)` / `json_each(?)` (#141, spec §4.1). A key array is an opaque
 * transport value list, so its bc element tag is the JS type of the READ-materialized key cell, NOT the
 * column's `sqlTypeToBcScalar` outType: an integer column materializes to a JS `bigint` (bc `int`),
 * a `date` to a string, a `bool` to a boolean.
 * Derived by composing {@link sqlTypeToMaterializeClass} (the read de-box class) with the base scalar,
 * so it stays the SINGLE type-system SoT — no hand-rolled type table at the relation call site.
 */
export function keyArrayElemScalar(sqlType: string): BcScalar {
  switch (sqlTypeToMaterializeClass(sqlType)) {
    case 'int':
      return 'int'; // materializes to a JS bigint → bc int
    case 'date':
      return 'string'; // materializes to a TZ string → bc string
    case 'bool':
      return 'bool';
    case 'passthrough':
      // float stays a JS number (bc float); text / uuid / decimal-as-string / json are all bc string.
      return sqlTypeToBcScalar(sqlType) === 'float' ? 'float' : 'string';
  }
}

/** bc's `int` is a checked i64 (`behavior-contracts` #272): a wider value is outside the value model. */
const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;
function checkI64(v: bigint): bigint {
  if (v < I64_MIN || v > I64_MAX) {
    throw new Error(`materialize int: ${v} is outside the i64 range behavior-contracts' \`int\` admits`);
  }
  return v;
}

/** The PostgreSQL types of bits: `BIT`, and `VARBIT` and the arrays of both, which PostgreSQL has no number of. */
const PG_BIT = 1560;
const PG_BITS: ReadonlySet<number> = new Set([PG_BIT, 1561, 1562, 1563]);

/** The columns of bits of a row PostgreSQL returned, and whether each is a `BIT`. `pg` gives their digits as a text, as those of a number. */
const BIT_COLUMNS = new WeakMap<object, ReadonlyMap<string, boolean>>();

/** Keeps which columns of the rows of `result`, as `pg` returned it, are of bits. */
export function noteBits<R extends { rows: object[]; fields?: readonly { readonly name: string; readonly dataTypeID: number }[] }>(result: R): R {
  const bits = result.fields?.filter((f) => PG_BITS.has(f.dataTypeID));
  if (bits !== undefined && bits.length > 0) {
    const columns = new Map(bits.map((f) => [f.name, f.dataTypeID === PG_BIT]));
    for (const row of result.rows) BIT_COLUMNS.set(row, columns);
  }
  return result;
}

/** The columns of bits of `rows`, as PostgreSQL returned them. */
export const bitColumns = (rows: readonly object[] | undefined): ReadonlyMap<string, boolean> | undefined => rows?.[0] && BIT_COLUMNS.get(rows[0]);

/** Keeps that `columns` of `rows` are of bits, which a middleware gave for the rows PostgreSQL returned: it may copy them. */
export function keepBits(columns: ReturnType<typeof bitColumns>, rows: readonly object[] | undefined): void {
  if (columns !== undefined && rows !== undefined) for (const row of rows) BIT_COLUMNS.set(row, columns);
}

/** Makes the integer of the bits of `row` in `made`, for the columns `isNumber` says are declared a number. */
export function readBits(row: object, made: Record<string, unknown>, isNumber: (column: string) => boolean): void {
  BIT_COLUMNS.get(row)?.forEach((isBit, column) => {
    const bits = made[column];
    if (typeof bits !== 'string' || !isNumber(column)) return;
    if (!isBit) throw new Error(`the column '${column}' holds a bit string of no fixed length, which is no number: declare it @column.text()`);
    made[column] = BigInt(`0b${bits}`);
  });
}

/**
 * Coerce ONE raw driver cell to the JS form its {@link MaterializeClass} declares (issue #59 TS
 * read-path de-box). NULL passes through (nullable columns). This is driver-agnostic: it accepts
 * whatever form each driver returned for the class and normalizes it —
 *   - `int64`: a string (pg int8 / mysql2 bigNumberStrings), a bigint (better-sqlite3 safeIntegers),
 *              or a safe JS number → an EXACT decimal STRING (JSON-safe, value-preserving). An
 *              already-rounded unsafe JS number is a hard error (precision was lost upstream).
 *   - `int32`: a bigint (a driver in safe-integer mode) or string → `number`; a number stays.
 *   - `date` : a JS Date → its textual form; a string stays (already the textual form).
 *   - `bool` : `0`/`1`/`0n`/`1n` → boolean; a boolean stays.
 *   - `passthrough`: unchanged.
 */
export function materializeCell(value: unknown, klass: MaterializeClass): unknown {
  if (value === null || value === undefined) return value;
  switch (klass) {
    case 'int': {
      // An integer column reads back as a JS `bigint` — behavior-contracts' `int`, checked i64. The
      // drivers already hand one over; accept the other exact forms a driver may still produce, and
      // refuse anything that has ALREADY lost the value before it got here.
      if (typeof value === 'bigint') return checkI64(value);
      if (typeof value === 'string') {
        if (!/^-?\d+$/.test(value)) throw new Error(`materialize int: driver returned a non-integer string '${value}'`);
        return checkI64(BigInt(value)); // pg int8-as-string / mysql2 bigNumberStrings
      }
      if (typeof value === 'number') {
        if (!Number.isInteger(value)) throw new Error(`materialize int: driver returned a non-integer number ${value} for an integer column`);
        if (!Number.isSafeInteger(value)) {
          throw new Error(
            `materialize int: driver returned an UNSAFE JS number ${value} for an integer column — ` +
              `precision was already lost before materialization (the driver must return integers as ` +
              `bigint/string, not a rounded double). Configure the driver (better-sqlite3 safeIntegers / ` +
              `mysql2 supportBigNumbers+bigNumberStrings / pg int-as-bigint).`,
          );
        }
        return BigInt(value);
      }
      throw new Error(`materialize int: unexpected driver JS type ${typeof value}`);
    }
    case 'date': {
      if (typeof value === 'string') return value;
      if (value instanceof Date) return dateToTzString(value);
      throw new Error(`materialize date: unexpected driver JS type ${typeof value}`);
    }
    case 'bool': {
      if (typeof value === 'boolean') return value;
      if (typeof value === 'number') return value !== 0;
      if (typeof value === 'bigint') return value !== 0n;
      // A driver in TEXT mode (or the legacy v1 DBModel read path, issue #9) may hand a BOOLEAN over as
      // its textual form: pg's `t`/`f`, or `true`/`false`/`1`/`0`. Normalize those to a JS boolean too,
      // so a single coercion path serves both the v2 native-driver read and the v1 text-mode read.
      if (typeof value === 'string') {
        const s = value.trim().toLowerCase();
        if (s === 't' || s === 'true' || s === '1') return true;
        if (s === 'f' || s === 'false' || s === '0') return false;
      }
      throw new Error(`materialize bool: unexpected driver JS type ${typeof value} (${String(value)})`);
    }
    case 'passthrough':
      return value;
  }
}

/**
 * Render a JS `Date` (a driver that was NOT configured for date-as-string) to a TZ-attached
 * string. A `Date` has no calendar-vs-timestamp distinction, so we emit the full ISO-8601 instant
 * (UTC, `Z`-suffixed) — a lossless, TZ-carrying textual form. The PREFERRED path is to configure
 * the driver to return the native textual form directly (pg `setTypeParser`, mysql2 `dateStrings`);
 * this fallback guarantees a STRING is returned even if a driver slips a Date through.
 */
function dateToTzString(d: Date): string {
  return d.toISOString();
}

/**
 * A column-type resolver: `(table, column) → SQL type token`. It is the SoT (spec §4.1: the
 * `schema.sql` DDL) a codegen `outType` derivation consults to type each SELECT projection column.
 * MUST throw (never return a default) when a `table.column` is unknown — an unmappable column is a
 * hard error (no-assume, no-fallback), never a silent boxed fallback.
 */
export type ColumnTypeResolver = (table: string, column: string) => string;

/**
 * The declared SQL type of each of `columns` of `table` (`column → type`), via a fail-closed resolver —
 * the per-column type map the MySQL single-JSON-param forms type their key / value elements by
 * (`json-array.ts` `ColumnTypes`).
 */
export function declaredColumnTypes(resolve: ColumnTypeResolver, table: string, columns: readonly string[]): Record<string, string> {
  return Object.fromEntries(columns.map((c) => [c, resolve(table, c)]));
}

/**
 * A resolver that yields the TS read-path {@link MaterializeClass} of a `(table, column)`, or
 * `undefined` when the column's type is unknown/untypeable. Unlike {@link ColumnTypeResolver} this
 * is TOLERANT (never throws for an unknown column) — it drives the ALWAYS-ON production read-path
 * materialization (issue #59), which must degrade to leaving an untyped column as the raw driver
 * value rather than failing a real read. It is derived automatically from the DB's own schema (the
 * live column-type SoT), so it fires for EVERY production read with no caller-supplied resolver.
 */
export type MaterializeResolver = (table: string, column: string) => MaterializeClass | undefined;

/**
 * A `table → (column → SQL type)` map → a TOLERANT {@link MaterializeResolver}: an unknown
 * `(table, column)` or an un-mappable SQL type resolves to `undefined` (the raw driver value is
 * kept). Retained for callers that WANT tolerance (e.g. optional/introspection contexts). The
 * ALWAYS-ON registration path uses the FAIL-CLOSED variant below instead.
 */
export function materializeResolverFromColumnMap(
  columnTypes: ReadonlyMap<string, ReadonlyMap<string, string>>,
): MaterializeResolver {
  return (table, column) => {
    const sqlType = columnTypes.get(table)?.get(column);
    return sqlType === undefined ? undefined : materializeClassOrUndefined(sqlType);
  };
}

/**
 * A `table → (column → SQL type)` map → a FAIL-CLOSED {@link MaterializeResolver} (issue #59 audit):
 * an undeclared `(table, column)` THROWS (naming the model/table/column) — reconciled with the
 * codegen resolver so the TS read path can NEVER silently skip de-box for an undeclared projected
 * column (which would leak a rounded i64). A DECLARED column returns its materialize class (incl.
 * `passthrough` for float/text/decimal/json — a no-op coercion, but it WAS type-checked). This is the
 * resolver the registration precomputes ONCE from the model's INLINE `columns` declaration and
 * carries on the contract — pure in-memory lookups, ZERO per-read DB introspection.
 */
export function failClosedMaterializeResolverFromColumnMap(
  columnTypes: ReadonlyMap<string, ReadonlyMap<string, string>>,
): MaterializeResolver {
  const resolveSqlType = columnTypeResolverFromColumnMap(columnTypes); // throws on undeclared
  return (table, column) => {
    const sqlType = resolveSqlType(table, column); // fail-closed: throws for an undeclared column
    // A declared column's SQL type must map to a known materialize class (the §4.1 closed set); an
    // unknown token on a DECLARED column is a hard error too (never a silent skip).
    return sqlTypeToMaterializeClass(sqlType);
  };
}

/**
 * A `table → (column → SQL type)` map → a fail-closed {@link ColumnTypeResolver} (the codegen
 * `outType` SoT). THROWS for an unknown `table`/`column` (no-assume, no-fallback — a typed-native
 * read must not silently box an untyped column). Built from the model's INLINE `columns` declaration
 * at registration, it replaces the external `schemaColumnTypeResolver(ddl)` as the codegen type
 * source, so `deriveReadRow` (the read de-box SSoT) reads the declared types.
 */
export function columnTypeResolverFromColumnMap(
  columnTypes: ReadonlyMap<string, ReadonlyMap<string, string>>,
): ColumnTypeResolver {
  return (table, column) => {
    const cols = columnTypes.get(table);
    if (cols === undefined) {
      throw new Error(
        `litedbmodel type system (spec §4.1): table '${table}' has no inline column-type declaration ` +
          `(the model's \`columns\` map). Declare it (\`static columns = { ${table}: { … } }\`) so its ` +
          `SELECT projection can be typed. Known tables: ${[...columnTypes.keys()].join(', ') || '<none>'}. No-assume, no-fallback.`,
      );
    }
    const sqlType = cols.get(column);
    if (sqlType === undefined) {
      throw new Error(
        `litedbmodel type system (spec §4.1): column '${column}' not declared on table '${table}' ` +
          `(declared: ${[...cols.keys()].join(', ')}). Add it to the model's inline \`columns\`. No-assume, no-fallback.`,
      );
    }
    return sqlType;
  };
}

/** {@link sqlTypeToMaterializeClass} but TOLERANT: returns `undefined` for an unknown SQL type. */
export function materializeClassOrUndefined(sqlType: string): MaterializeClass | undefined {
  try {
    return sqlTypeToMaterializeClass(sqlType);
  } catch {
    return undefined;
  }
}

/**
 * Parse a list of `CREATE TABLE` DDL statements into a `table → (column → SQL type)` map. This is
 * the spec §4.1 SoT: the physical SQL type of each column, from which `sqlTypeToBcScalar` derives
 * the bc `outType` scalar for typed codegen. Only the base column definitions are read; table-level
 * constraints (`PRIMARY KEY (…)`, `FOREIGN KEY …`, `UNIQUE (…)`, `CHECK …`) are skipped. A column's
 * type is its first token after the name (e.g. `id INTEGER PRIMARY KEY` → `INTEGER`). Column names
 * quoted with `"`/`` ` ``/`[]` are unquoted. Non-`CREATE TABLE` statements (INSERT seed rows, etc.)
 * are ignored, so a mixed schema+seed list is accepted as-is.
 */
export function parseSchemaColumnTypes(ddl: readonly string[]): Map<string, Map<string, string>> {
  const tables = new Map<string, Map<string, string>>();
  const CREATE = /^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."`[\]]+)\s*\(([\s\S]*)\)\s*;?\s*$/i;
  const unquote = (s: string): string => s.replace(/^["`[]|["`\]]$/g, '');
  // Column/constraint list keywords that start a TABLE-LEVEL constraint (not a column definition).
  const TABLE_CONSTRAINT = /^(PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT|KEY|INDEX)\b/i;
  for (const stmt of ddl) {
    const m = CREATE.exec(stmt);
    if (m === null) continue; // not a CREATE TABLE (seed INSERT / pragma / etc.) — skip
    const table = unquote(m[1].trim());
    const cols = new Map<string, string>();
    for (const entry of splitTopLevel(m[2])) {
      const line = entry.trim();
      if (line.length === 0) continue;
      if (TABLE_CONSTRAINT.test(line)) continue; // table-level constraint, not a column
      // `<name> <TYPE...> [constraints]` — the type is the token(s) up to the first constraint
      // keyword or the end. `parseColumnDef` returns `{ name, sqlType }` or undefined (unparseable).
      const parsed = parseColumnDef(line);
      if (parsed === undefined) continue;
      cols.set(parsed.name, parsed.sqlType);
    }
    tables.set(table, cols);
  }
  return tables;
}

/** Split a CREATE TABLE column list on TOP-LEVEL commas (commas inside `(…)`, e.g. `DECIMAL(10,2)`, stay). */
function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of body) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur.trim().length > 0) parts.push(cur);
  return parts;
}

/** The SQL-type keywords that may form a multi-word type (so `CHARACTER VARYING`, `DOUBLE PRECISION` stay whole). */
const TYPE_CONTINUATION = /^(VARYING|PRECISION)$/i;

/** Parse one `<name> <TYPE...>` column definition into `{ name, sqlType }`. Undefined when unparseable. */
function parseColumnDef(line: string): { name: string; sqlType: string } | undefined {
  const unquote = (s: string): string => s.replace(/^["`[]|["`\]]$/g, '');
  const nameMatch = /^([A-Za-z0-9_."`[\]]+)\s+(.*)$/.exec(line);
  if (nameMatch === null) return undefined;
  const name = unquote(nameMatch[1]);
  const rest = nameMatch[2].trim();
  // The type is the leading token plus any `(...)` size/precision, plus a continuation word
  // (`CHARACTER VARYING`, `DOUBLE PRECISION`). Everything after is column constraints.
  const typeMatch = /^([A-Za-z0-9_]+(?:\s*\([^)]*\))?)\s*(.*)$/.exec(rest);
  if (typeMatch === null) return undefined;
  let sqlType = typeMatch[1].trim();
  const after = typeMatch[2].trim();
  const nextWord = /^([A-Za-z]+)/.exec(after);
  if (nextWord !== null && TYPE_CONTINUATION.test(nextWord[1])) sqlType = `${sqlType} ${nextWord[1]}`;
  if (sqlType.length === 0) return undefined;
  return { name, sqlType };
}

/**
 * Build a {@link ColumnTypeResolver} from CREATE TABLE DDL (spec §4.1 SoT). The resolver throws
 * (no default) for any `table.column` the DDL does not declare — an unknown column is a hard error
 * (no-assume, no-fallback), so a codegen `outType` derivation can never silently box an untyped row.
 */
export function schemaColumnTypeResolver(ddl: readonly string[]): ColumnTypeResolver {
  const tables = parseSchemaColumnTypes(ddl);
  return (table: string, column: string): string => {
    const cols = tables.get(table);
    if (cols === undefined) {
      throw new Error(
        `litedbmodel type system (spec §4.1): no schema for table '${table}' — cannot type its ` +
          `SELECT projection for typed codegen. The DDL (schema.sql SoT) must declare the table ` +
          `(known: ${[...tables.keys()].join(', ') || '<none>'}). No-assume, no-fallback.`,
      );
    }
    const sqlType = cols.get(column);
    if (sqlType === undefined) {
      throw new Error(
        `litedbmodel type system (spec §4.1): column '${column}' not declared on table '${table}' ` +
          `(known columns: ${[...cols.keys()].join(', ')}). A projected column with no schema type ` +
          `cannot be typed for de-boxed codegen. No-assume, no-fallback.`,
      );
    }
    return sqlType;
  };
}
