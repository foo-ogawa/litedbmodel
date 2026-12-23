import { column } from '../../src/decorators';
import type { Dialect, Lang, Value } from './model';

/** 1 つの値。`lit` は DDL の seed に書く SQL の定数、`text` は DB が文字列にした時の値（省くと `want` から作る）。 */
export interface Sample {
  readonly lit: string;
  readonly want: Value;
  readonly text?: string;
  readonly perLang?: Readonly<Record<Lang, Value>>;
}

export interface TypeRow {
  /** 列の名前。入口の名前にもなる。 */
  readonly name: string;
  readonly on: Dialect;
  /** `CREATE TABLE` の型。 */
  readonly ddl: string;
  /** モデルが宣言する型。 */
  readonly declared: string;
  readonly family: () => PropertyDecorator;
  readonly samples: readonly Sample[];
}

const F = {
  int: () => column.bigint() as PropertyDecorator, float: () => column.number() as PropertyDecorator, dec: () => column.decimal() as PropertyDecorator,
  text: () => column.text() as PropertyDecorator, bool: () => column.boolean() as PropertyDecorator, date: () => column.date() as PropertyDecorator,
  time: () => column.datetime() as PropertyDecorator, uuid: () => column.uuid() as PropertyDecorator, json: () => column.json() as PropertyDecorator,
  texts: () => column.stringArray() as PropertyDecorator, ints: () => column.intArray() as PropertyDecorator, decs: () => column.numericArray() as PropertyDecorator,
  bools: () => column.booleanArray() as PropertyDecorator, times: () => column.datetimeArray() as PropertyDecorator,
};
const q = (s: string): string => `'${s.replace(/'/g, "''")}'`;
/** 文字列のまま読み書きする値。 */
const str = (...v: string[]): Sample[] => v.map((s) => ({ lit: q(s), want: s }));
const int = (...v: bigint[]): Sample[] => v.map((n) => ({ lit: String(n), want: n }));
const float = (...v: [number, string?][]): Sample[] => v.map(([n, text]) => ({ lit: String(n), want: n, ...(text === undefined ? {} : { text }) }));
const type = (on: Dialect, name: string, ddl: string, declared: string, family: () => PropertyDecorator, samples: readonly Sample[]): TypeRow => ({ on, name, ddl, declared, family, samples });

const I64 = [2n ** 63n - 1n, -(2n ** 63n), 2n ** 53n + 1n, 0n];
const WORDS = ['日本語', '😀 絵文字', '', ' 前後の空白 ', "引用符 ' \" \\ 改行\n"];
const JSON_TEXTS = ['{"a": 1, "b": [true, null, "日本語"], "c": {"d": 1.5}}', 'null', '"s"', '[1, 2]', '12'];

/** 宣言できる全部の型（`src/scp/coltype.ts`）と、その境界の値。 */
export const TYPES: readonly TypeRow[] = [
  // ── PostgreSQL ──
  type('postgres', 'i2', 'SMALLINT', 'SMALLINT', F.int, int(32767n, -32768n)),
  type('postgres', 'i4', 'INTEGER', 'INTEGER', F.int, int(2147483647n, -2147483648n)),
  type('postgres', 'i8', 'BIGINT', 'BIGINT', F.int, int(...I64)),
  type('postgres', 'f8', 'DOUBLE PRECISION', 'DOUBLE', F.float, float([1.1], [1e300, '1e+300'], [2, '2'])),
  type('postgres', 'tx', 'TEXT', 'TEXT', F.text, str(...WORDS)),
  type('postgres', 'vc', 'VARCHAR(40)', 'VARCHAR', F.text, str(...WORDS)),
  type('postgres', 'ch', 'CHAR(3)', 'CHAR', F.text, [{ lit: "'ab'", want: 'ab ', text: 'ab' }]),
  type('postgres', 'uu', 'UUID', 'UUID', F.uuid, str('6ba7b810-9dad-11d1-80b4-00c04fd430c8', '00000000-0000-0000-0000-000000000000')),
  type('postgres', 'bo', 'BOOLEAN', 'BOOLEAN', F.bool, [{ lit: 'TRUE', want: true }, { lit: 'FALSE', want: false }]),
  type('postgres', 'da', 'DATE', 'DATE', F.date, str('2026-06-01', '0001-01-01', '9999-12-31')),
  type('postgres', 'ts', 'TIMESTAMP', 'TIMESTAMP', F.time, str('2026-06-01 04:30:00', '2026-06-01 04:30:00.5', '2026-06-01 04:30:00.123456')),
  // ── MySQL ──
  type('mysql', 'i1', 'TINYINT', 'TINYINT', F.int, int(127n, -128n)),
  type('mysql', 'b1', 'TINYINT(1)', 'TINYINT', F.int, int(0n, 1n)),
  type('mysql', 'i2', 'SMALLINT', 'SMALLINT', F.int, int(32767n, -32768n)),
  type('mysql', 'i3', 'MEDIUMINT', 'MEDIUMINT', F.int, int(8388607n, -8388608n)),
  type('mysql', 'i4', 'INT', 'INT', F.int, int(2147483647n, -2147483648n)),
  type('mysql', 'u4', 'INT UNSIGNED', 'INT', F.int, int(4294967295n)),
  type('mysql', 'i8', 'BIGINT', 'BIGINT', F.int, int(...I64)),
  type('mysql', 'u8', 'BIGINT UNSIGNED', 'BIGINT', F.int, int(5n, 2n ** 63n - 1n)),
  type('mysql', 'f8', 'DOUBLE', 'DOUBLE', F.float, float([1.1], [2, '2'])),
  type('mysql', 'dc', 'DECIMAL(12,2)', 'DECIMAL', F.dec, str('500.00', '-0.50', '123.45')),
  type('mysql', 'nu', 'DECIMAL(40,10)', 'NUMERIC', F.dec, str('12345678901234567890.1234567890', '500.0000000000')),
  type('mysql', 'tx', 'TEXT', 'TEXT', F.text, str(...WORDS).map((s) => ({ ...s, lit: s.lit.replace(/\\/g, '\\\\') }))),
  type('mysql', 'vc', 'VARCHAR(40)', 'VARCHAR', F.text, str('日本語', '😀 絵文字', '')),
  type('mysql', 'ch', 'CHAR(3)', 'CHAR', F.text, str('ab')),
  type('mysql', 'uu', 'CHAR(36)', 'UUID', F.uuid, str('6ba7b810-9dad-11d1-80b4-00c04fd430c8')),
  type('mysql', 'da', 'DATE', 'DATE', F.date, str('2026-06-01', '1000-01-01', '9999-12-31')),
  type('mysql', 'dt', 'DATETIME', 'DATETIME', F.time, str('2026-06-01 04:30:00', '2026-06-01 00:00:00')),
  type('mysql', 'ts', 'TIMESTAMP NULL', 'TIMESTAMP', F.time, str('2026-06-01 04:30:00')),
  // ── SQLite ──
  type('sqlite', 'i4', 'INTEGER', 'INTEGER', F.int, int(...I64)),
  type('sqlite', 'i8', 'BIGINT', 'BIGINT', F.int, int(...I64)),
  type('sqlite', 'f8', 'REAL', 'REAL', F.float, float([1.1], [2, '2.0'])),
  type('sqlite', 'tx', 'TEXT', 'TEXT', F.text, str(...WORDS)),
  type('sqlite', 'vc', 'VARCHAR(40)', 'VARCHAR', F.text, str(...WORDS)),
  type('sqlite', 'uu', 'UUID', 'UUID', F.uuid, str('6ba7b810-9dad-11d1-80b4-00c04fd430c8')),
  type('sqlite', 'da', 'DATE', 'DATE', F.date, str('2026-06-01', '9999-12-31')),
  type('sqlite', 'dt', 'DATETIME', 'DATETIME', F.time, str('2026-06-01 04:30:00')),
  type('sqlite', 'ts', 'TIMESTAMP', 'TIMESTAMP', F.time, str('2026-06-01 04:30:00')),
  type('sqlite', 'tz', 'TIMESTAMPTZ', 'TIMESTAMPTZ', F.time, str('2026-06-01T04:30:00+09:00')),
  type('sqlite', 'tm', 'TIME', 'TIME', F.time, str('08:05:00', '08:05:00.25')),
  type('sqlite', 'js', 'JSON', 'JSON', F.json, str(...JSON_TEXTS.slice(0, 4))),
];

export const typesOf = (d: Dialect): readonly TypeRow[] => TYPES.filter((t) => t.on === d);
/** `CAST` した時の文字。 */
export const textOf = (s: Sample): string => s.text ?? (typeof s.want === 'string' ? s.want : String(s.want));

/** 親子のキーに使う型。値は 2 つで、それぞれに子が 1 行ある。 */
export const KEY_TYPES: Readonly<Record<Dialect, readonly string[]>> = {
  postgres: ['i4', 'i8', 'tx', 'bo', 'da', 'ts'],
  mysql: ['i4', 'i8', 'nu', 'tx', 'da'],
  sqlite: ['i4', 'i8', 'tx', 'uu', 'da'],
};
