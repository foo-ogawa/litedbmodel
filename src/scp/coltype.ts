/**
 * litedbmodel v2 型システム: SQL 型 → bc outType スカラの正規変換。
 *
 * litedbmodel は SQL バックエンド consumer なので **SQL 型を型の SoT** とする（TS の `number` は
 * INTEGER/REAL を区別できないため型の権威にしない）。typed codegen（bc typed-raw 脱box）の `outType`
 * 注記はこの変換で決まる。**曖昧/未知は error（no-assume・no-fallback）** — 既定値へ潰さない。
 *
 * 返すのは bc の scalar 型名（`typed.ts` の scalar union `"string"|"int"|"float"|"bool"|"null"`）。
 * 行/リレーションの構造型（`obj`/`arr`/`opt`）は列型ではなくクエリ由来なので本変換の対象外。
 */

import { Unsupported } from './unsupported';

/** bc typed outType のスカラ型（bc 0.3.0 の portable notation と一致；date 型は無い）。 */
// @implements TYPE-1
export type BcScalar = 'string' | 'int' | 'float' | 'bool' | 'null';

/** 値の型の表記（行・関連の構造を含む）。`opt` は NULL を取り得る事を表す。 */
// @implements TYPE-1, GEN-16
export type PortableType =
  | BcScalar
  | { readonly opt: PortableType }
  | { readonly arr: PortableType }
  | { readonly obj: Readonly<Record<string, PortableType>> };

/**
 * SQL 型トークンを基底型名へ正規化する SSoT（`sqlTypeToBcScalar` / `sqlTypeToMaterializeClass` が共有）。
 * 括弧のサイズ/精度と、型判定に無関係な列修飾（`UNSIGNED`/`ZEROFILL`/`PRECISION` と NULL 可否
 * `NOT NULL`/`NULL`）を落として基底型名だけを残す。NULL 可否は {@link sqlTypeIsNotNull} が別に読む
 * （型スカラと直交する — nullability は outType の `opt` ラップの有無、基底スカラではない）。
 */
// @implements TYPE-1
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
 * 主キーのような非 null 値を value 位置で消費できる）。既定（無指定）は
 * nullable（ドライバ列は NULL を返し得る）。
 */
// @implements GEN-16
export function sqlTypeIsNotNull(sqlType: string): boolean {
  return /\bNOT\s+NULL\b/i.test(sqlType);
}

/**
 * SQL 型（DDL のトークン。`DECIMAL(10,2)` 等の括弧やサイズは無視）→ bc outType スカラ。
 * 未知/曖昧は throw（fail-closed）。
 */
// @implements TYPE-1, GEN-12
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
    // date/timestamp は一旦 string。bc に date scalar が無く（behavior-contracts#84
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
      throw new Unsupported(
        `litedbmodel type system: no bc outType mapping for SQL type '${sqlType}' ` +
          `(normalized '${t}'). Add it to src/scp/coltype.ts or fix the column — ambiguous/unknown types ` +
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
// @implements COL-2, COL-3
export type MaterializeClass = 'int' | 'date' | 'bool' | 'passthrough';

/**
 * Derive the TS read-path {@link MaterializeClass} for a SQL type. Uses
 * the SAME normalization + closed-set discipline as {@link sqlTypeToBcScalar} (unknown ⇒ throw),
 * so a column that types for the bc scalar also types for materialization (and vice-versa). The
 * `int` covers every integer width (bc has one integer type); `date`/`bool` get their own class;
 * everything else is `passthrough`.
 */
// @implements TYPE-1
export function arrayElementType(sqlType: string): string | null {
  const m = /^(.+?)\s*\[\s*\]$/.exec(normalizeSqlTypeToken(sqlType));
  return m === null ? null : m[1].trim();
}

/** Is the column a text, which a collation or the spaces a `CHAR` ends with may make equal to another? A UUID is one, but on PostgreSQL. */
// @implements REL-1
export function isTextType(dialect: string, sqlType: string | undefined): boolean {
  if (sqlType === undefined) return false;
  const token = normalizeSqlTypeToken(sqlType);
  return (token === 'UUID' && dialect !== 'postgres') || /^(TEXT|TINYTEXT|MEDIUMTEXT|LONGTEXT|CHAR|CHARACTER|VARCHAR|NCHAR|NVARCHAR|BPCHAR|CITEXT|CLOB|STRING)$/.test(token);
}

/** The type of a column of bytes that is the key of a relation. The keys are sent as texts, in hex, which the statement decodes. */
// @implements REL-1-1, GEN-12-5
export const BYTES = 'BYTEA';

/** Is the column an exact number (DECIMAL / NUMERIC)? Its values are read as their decimal text. */
// @implements COL-2
export function isExactNumber(sqlType: string): boolean {
  const t = normalizeSqlTypeToken(sqlType);
  return t === 'DECIMAL' || t === 'NUMERIC';
}

// @implements TYPE-1, COL-2, COL-3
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
      throw new Unsupported(
        `litedbmodel type system: no materialization class for SQL type '${sqlType}' ` +
          `(normalized '${t}'). Add it to src/scp/coltype.ts or fix the column — ambiguous/unknown types ` +
          `are a hard error (no-assume, no-fallback), never defaulted.`,
      );
  }
}

/**
 * The bc scalar of a de-boxed READ KEY value — the element type a relation key-array (`pluck` → `.as`)
 * carries when it is bound to `= ANY($1)` / `json_each(?)` (#141). A key array is an opaque
 * transport value list, so its bc element tag is the JS type of the READ-materialized key cell, NOT the
 * column's `sqlTypeToBcScalar` outType: an integer column materializes to a JS `bigint` (bc `int`),
 * a `date` to a string, a `bool` to a boolean.
 * Derived by composing {@link sqlTypeToMaterializeClass} (the read de-box class) with the base scalar,
 * so it stays the SINGLE type-system SoT — no hand-rolled type table at the relation call site.
 */
// @implements REL-1-1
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

/**
 * The PostgreSQL type that the values of a column of `sqlType` are passed to a statement as, element by element:
 * one that holds every width of an integer or a float, the column's own where its values are carried as text (a
 * UUID, an exact number or a JSON value is not compared with `text`, and a CHAR is compared with `bpchar`), else
 * `text`. A date or a time is `timestamp`, which an array takes from the column itself
 * ({@link import('../drivers/pg-array-param').pgUnnestArray}).
 */
// @implements REL-1-1, SQL-2
export function pgElementType(sqlType: string): string {
  switch (sqlTypeToMaterializeClass(sqlType)) {
    case 'int':
      return 'bigint';
    case 'bool':
      return 'boolean';
    case 'date':
      return 'timestamp';
    case 'passthrough': {
      if (sqlTypeToBcScalar(sqlType) === 'float') return 'numeric';
      const declared = normalizeSqlTypeToken(sqlType);
      if (declared === 'CHAR' || declared === 'CHARACTER') return 'bpchar';
      return ['UUID', 'DECIMAL', 'NUMERIC', 'MONEY', 'JSON', 'JSONB'].includes(declared) ? declared.toLowerCase() : 'text';
    }
  }
}

/** The column of a failure, where it is known. */
// @implements COL-3, SEC-4
export const named = (column: string | undefined): string => (column === undefined ? '' : ` '${column}'`);

/** bc's `int` is a checked i64 (`behavior-contracts` #272): a wider value is outside the value model. */
// @implements COL-3
const I64_MIN = -(2n ** 63n);
// @implements COL-3
const I64_MAX = 2n ** 63n - 1n;
// @implements COL-3, SEC-4
function checkI64(v: bigint, column?: string): bigint {
  if (v < I64_MIN || v > I64_MAX) {
    throw new Error(`materialize int${named(column)}: the value is outside the i64 range behavior-contracts' \`int\` admits`);
  }
  return v;
}

/** The cells of MySQL `BIT` columns. They are bytes, as those of a binary column are: the driver, which knows the type, says which. */
// @implements COL-8
const BIT_CELLS = new WeakSet<object>();

/** Marks the cell of a `BIT` column, as the driver reads it. */
// @implements COL-8
export function bitCell<T>(cell: T): T {
  if (typeof cell === 'object' && cell !== null) BIT_CELLS.add(cell);
  return cell;
}

/** The integer a `BIT` cell holds; any other value as it is. */
// @implements COL-8
export function bitValue(value: unknown, column?: string): unknown {
  return BIT_CELLS.has(value as object) ? checkI64(BigInt(`0x${(value as Buffer).toString('hex')}`), column) : value;
}

/** The PostgreSQL types of bits: `BIT`, and `VARBIT` and the arrays of both, which PostgreSQL has no number of. */
// @implements COL-8
const PG_BIT = 1560;
// @implements COL-8
const PG_LOOSE_BITS: ReadonlySet<number> = new Set([1561, 1562, 1563]);

/** How a declared type reads a column of bits: as an integer, as a boolean, or as a list of numbers, which no bits are. */
export type BitsAs = 'int' | 'bool' | 'list';

/** Reads the cell of a `BIT` column of PostgreSQL as its digits, which `pg` gives; {@link bitsNumber} makes its number. */
// @implements COL-8
export const asBits = (digits: string): string => digits;
/** The same of the other types of bits. */
// @implements COL-8
export const asLooseBits = (digits: string): string => digits;

/** The reader of a type of bits, `undefined` for any other type. */
// @implements COL-8
export const bitsReader = (oid: number): typeof asBits | undefined => (oid === PG_BIT ? asBits : PG_LOOSE_BITS.has(oid) ? asLooseBits : undefined);

/** The value of the bits `digits` in a column declared `as`. */
// @implements COL-8
export function bitsNumber(digits: string, as: BitsAs, reader: typeof asBits, column: string): unknown {
  if (reader === asLooseBits || as === 'list') throw new Error(`the column '${column}' holds bits that are no number: declare it @column.text()`);
  return materializeCell(BigInt(`0b${digits}`), as, column);
}

/** The columns of bits of a row PostgreSQL returned, and the reader of each. The text of one is as that of a number. */
// @implements COL-8
const BIT_COLUMNS = new WeakMap<object, ReadonlyMap<string, typeof asBits>>();

/** Keeps which columns of the rows of `result`, as `pg` returned it, are of bits. */
// @implements COL-8
export function noteBits(rows: readonly object[], fields: readonly { readonly name: string; readonly dataTypeID: number }[] | undefined): void {
  const bits = fields?.flatMap(({ name, dataTypeID }) => { const reader = bitsReader(dataTypeID); return reader === undefined ? [] : [[name, reader] as const]; }) ?? [];
  if (bits.length === 0) return;
  const columns = new Map(bits);
  for (const row of rows) BIT_COLUMNS.set(row, columns);
}

/** The columns of bits of `rows`, as PostgreSQL returned them. */
// @implements COL-8, MW-1
export const bitColumns = (rows: readonly object[] | undefined): ReadonlyMap<string, typeof asBits> | undefined => rows?.[0] && BIT_COLUMNS.get(rows[0]);

/** Keeps that `columns` of `rows` are of bits, which a middleware gave for the rows PostgreSQL returned: it may copy them. */
// @implements COL-8, MW-1
export function keepBits(columns: ReturnType<typeof bitColumns>, rows: readonly object[] | undefined): void {
  if (columns !== undefined && rows !== undefined) for (const row of rows) BIT_COLUMNS.set(row, columns);
}

/** `row`, or a copy of it with the numbers of its columns of bits ({@link readBits}). */
// @implements COL-8
export function withBits<T extends Record<string, unknown>>(row: T, as: (column: string) => BitsAs | undefined): T {
  if (!BIT_COLUMNS.has(row)) return row;
  const made = { ...row };
  readBits(row, made, as);
  return made;
}

/** Has `made`, with the values of `row`, hold the numbers of the bits in the columns `as` says how to read. */
// @implements COL-8
export function readBits(row: object, made: Record<string, unknown>, as: (column: string) => BitsAs | undefined): void {
  BIT_COLUMNS.get(row)?.forEach((reader, column) => {
    const [digits, kind] = [made[column], as(column)];
    if (typeof digits === 'string' && kind !== undefined) made[column] = bitsNumber(digits, kind, reader, column);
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
 * A failure names `column`, where it is given, and the type that came; never the value.
 */
// @implements COL-2, COL-3, COL-8, COL-8-1, SEC-4
export function materializeCell(value: unknown, klass: MaterializeClass, column?: string): unknown {
  if (value === null || value === undefined) return value;
  switch (klass) {
    case 'int': {
      // An integer column reads back as a JS `bigint` — behavior-contracts' `int`, checked i64. The
      // drivers already hand one over; accept the other exact forms a driver may still produce, and
      // refuse anything that has ALREADY lost the value before it got here.
      if (typeof value === 'bigint') return checkI64(value, column);
      if (typeof value === 'string') {
        if (!/^-?\d+$/.test(value)) throw new Error(`materialize int${named(column)}: driver returned a non-integer string`);
        return checkI64(BigInt(value), column); // pg int8-as-string / mysql2 bigNumberStrings
      }
      if (typeof value === 'number') {
        if (!Number.isInteger(value)) throw new Error(`materialize int${named(column)}: driver returned a non-integer number for an integer column`);
        if (!Number.isSafeInteger(value)) {
          throw new Error(
            `materialize int${named(column)}: driver returned an UNSAFE JS number for an integer column — ` +
              `precision was already lost before materialization (the driver must return integers as ` +
              `bigint/string, not a rounded double). Configure the driver (better-sqlite3 safeIntegers / ` +
              `mysql2 supportBigNumbers+bigNumberStrings / pg int-as-bigint).`,
          );
        }
        return BigInt(value);
      }
      const bit = bitValue(value, column);
      if (bit !== value) return bit;
      throw new Error(`materialize int${named(column)}: unexpected driver JS type ${typeof value}`);
    }
    case 'date': {
      if (typeof value === 'string') return value;
      if (value instanceof Date) return dateToTzString(value);
      throw new Error(`materialize date${named(column)}: unexpected driver JS type ${typeof value}`);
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
      const bit = bitValue(value, column);
      if (bit !== value) return bit !== 0n;
      throw new Error(`materialize bool${named(column)}: unexpected driver JS type ${typeof value}`);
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
// @implements COL-2
function dateToTzString(d: Date): string {
  return d.toISOString();
}

/**
 * A column-type resolver: `(table, column) → SQL type token`. It is the SoT (the
 * `schema.sql` DDL) a codegen `outType` derivation consults to type each SELECT projection column.
 * MUST throw (never return a default) when a `table.column` is unknown — an unmappable column is a
 * hard error (no-assume, no-fallback), never a silent boxed fallback.
 */
// @implements TYPE-1
export type ColumnTypeResolver = (table: string, column: string) => string;

/**
 * The declared SQL type of each of `columns` of `table` (`column → type`), via a fail-closed resolver —
 * the per-column type map the MySQL single-JSON-param forms type their key / value elements by
 * (`json-array.ts` `ColumnTypes`).
 */
// @implements SQL-2, REL-1-1
export function declaredColumnTypes(resolve: ColumnTypeResolver, table: string, columns: readonly string[]): Record<string, string> {
  return Object.fromEntries(columns.map((c) => [c, resolve(table, c)]));
}

/**
 * A `table → (column → SQL type)` map → a fail-closed {@link ColumnTypeResolver} (the codegen
 * `outType` SoT). THROWS for an unknown `table`/`column` (no-assume, no-fallback — a typed-native
 * read must not silently box an untyped column). Built from the model's INLINE `columns` declaration
 * at registration, it is the codegen type
 * source, so `deriveReadRow` (the read de-box SSoT) reads the declared types.
 */
// @implements TYPE-1
export function columnTypeResolverFromColumnMap(
  columnTypes: ReadonlyMap<string, ReadonlyMap<string, string>>,
): ColumnTypeResolver {
  return (table, column) => {
    const cols = columnTypes.get(table);
    if (cols === undefined) {
      throw new Unsupported(
        `litedbmodel type system: table '${table}' has no inline column-type declaration ` +
          `(the model's \`columns\` map). Declare it (\`static columns = { ${table}: { … } }\`) so its ` +
          `SELECT projection can be typed. Known tables: ${[...columnTypes.keys()].join(', ') || '<none>'}. No-assume, no-fallback.`,
      );
    }
    const sqlType = cols.get(column);
    if (sqlType === undefined) {
      throw new Unsupported(
        `litedbmodel type system: column '${column}' not declared on table '${table}' ` +
          `(declared: ${[...cols.keys()].join(', ')}). Add it to the model's inline \`columns\`. No-assume, no-fallback.`,
      );
    }
    return sqlType;
  };
}
