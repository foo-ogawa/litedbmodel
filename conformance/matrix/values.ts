// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- the declaration is not in the program of every tsconfig that reads this file
/// <reference path="./js-yaml.d.ts" />
/**
 * 型ごとの境界の値。正本は `ssot/instances/value-type.yaml`（Contract `litedbmodel.value-type`）で、ここは読むだけ。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadAll } from 'js-yaml';
import { column } from '../../src/decorators';
import type { Dialect, Except, Lang, Value } from './model';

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
  /** 書くと、型の決めで `want` になる値と、書く時に失敗する値（`want` が無い）。 */
  readonly writes: readonly { readonly give: Value; readonly want?: Value }[];
  /** 列には入るが、宣言した型では読めない値（SQL の定数）と、読んだ時の失敗の code。 */
  readonly unreadable: readonly { readonly lit: string; readonly code: string }[];
  /** 今は失敗すると分かっている使い方と、言語ごとの理由。 */
  readonly known?: Known;
}

/** 読む、1 行ずつ書く、一覧で書く、探す（条件とキーで比べる）、範囲の外の値を断る、宣言した型で読めない値（64 bit に入る整数・入らない整数）を書く。 */
export type Known = Readonly<Partial<Record<'read' | 'write' | 'list' | 'find' | 'refuse' | 'within64' | 'beyond64', Except>>>;

/** 表の値の書き方。整数は YAML の数の範囲を超えるので、どの種類も文字列で持つ。一覧は JSON で、整数の一覧の要素は文字列。 */
interface Written {
  readonly kind: 'null' | 'bool' | 'int' | 'float' | 'string' | 'bools' | 'ints' | 'floats' | 'strings';
  readonly text: string;
}

interface Instance {
  readonly dialect: Dialect;
  readonly name: string;
  readonly ddl: string;
  readonly declared: string;
  readonly samples: readonly { readonly lit: string; readonly want: Written; readonly text?: string; readonly perLang?: Readonly<Record<Lang, Written>> }[];
  readonly writes?: readonly { readonly give: Written; readonly want?: Written }[];
  readonly unreadable?: TypeRow['unreadable'];
  readonly known?: Known;
  readonly verifiesTargets: readonly string[];
}

const FAMILIES: ReadonlyArray<readonly [() => PropertyDecorator, readonly string[]]> = [
  [() => column.bigint() as PropertyDecorator, ['TINYINT', 'SMALLINT', 'MEDIUMINT', 'INT', 'INTEGER', 'BIGINT', 'INT2', 'INT4', 'INT8', 'SERIAL', 'SERIAL2', 'SERIAL4', 'SERIAL8', 'SMALLSERIAL', 'BIGSERIAL']],
  [() => column.number() as PropertyDecorator, ['REAL', 'FLOAT', 'DOUBLE', 'FLOAT4', 'FLOAT8']],
  [() => column.decimal() as PropertyDecorator, ['DECIMAL', 'NUMERIC', 'MONEY']],
  [() => column.text() as PropertyDecorator, ['TEXT', 'VARCHAR', 'CHAR', 'CHARACTER', 'CHARACTER VARYING', 'CLOB']],
  [() => column.boolean() as PropertyDecorator, ['BOOLEAN', 'BOOL']],
  [() => column.date() as PropertyDecorator, ['DATE']],
  [() => column.datetime() as PropertyDecorator, ['DATETIME', 'TIMESTAMP', 'TIMESTAMPTZ', 'TIME']],
  [() => column.uuid() as PropertyDecorator, ['UUID']],
  [() => column.json() as PropertyDecorator, ['JSON', 'JSONB']],
  [() => column.stringArray() as PropertyDecorator, ['TEXT[]', 'NUMERIC[]', 'TIMESTAMP[]']],
  [() => column.intArray() as PropertyDecorator, ['INT[]', 'BIGINT[]']],
  [() => column.numericArray() as PropertyDecorator, ['DOUBLE[]']],
  [() => column.booleanArray() as PropertyDecorator, ['BOOLEAN[]']],
];

const familyOf = (declared: string): (() => PropertyDecorator) => {
  const found = FAMILIES.find(([, types]) => types.includes(declared));
  if (found === undefined) throw new Error(`value-type: no column decorator for the declared type ${declared}`);
  return found[0];
};

const valueOf = ({ kind, text }: Written): Value => {
  if (kind === 'ints') return (JSON.parse(text) as string[]).map(BigInt);
  if (kind === 'bools' || kind === 'floats' || kind === 'strings') return JSON.parse(text) as Value[];
  return kind === 'null' ? null : kind === 'bool' ? text === 'true' : kind === 'int' ? BigInt(text) : kind === 'float' ? Number(text) : text;
};

const sampleOf = ({ lit, want, text, perLang }: Instance['samples'][number]): Sample => ({
  lit,
  want: valueOf(want),
  ...(text === undefined ? {} : { text }),
  ...(perLang === undefined ? {} : { perLang: Object.fromEntries(Object.entries(perLang).map(([lang, v]) => [lang, valueOf(v)])) as Record<Lang, Value> }),
});

// matrix の実行はリポジトリの直下で行う（束ねた後の場所に依らない）。
const INSTANCES = loadAll(readFileSync(join(process.cwd(), 'ssot', 'instances', 'value-type.yaml'), 'utf8')) as Instance[];

/** 宣言できる全部の型（`src/scp/coltype.ts`）と、その境界の値。 */
export const TYPES: readonly TypeRow[] = INSTANCES.map((i) => ({
  on: i.dialect, name: i.name, ddl: i.ddl, declared: i.declared, family: familyOf(i.declared), samples: i.samples.map(sampleOf),
  writes: (i.writes ?? []).map(({ give, want }) => ({ give: valueOf(give), ...(want === undefined ? {} : { want: valueOf(want) }) })),
  unreadable: i.unreadable ?? [],
  ...(i.known === undefined ? {} : { known: i.known }),
}));

export const typesOf = (d: Dialect): readonly TypeRow[] => TYPES.filter((t) => t.on === d);
/** 読めない・1 行ずつか一覧で書けない言語が在る型は、ほかの型と一緒の行では読み書きせず、書いた値は DB の文字で見る。 */
export const isApart = (t: TypeRow): boolean => t.known?.read !== undefined || t.known?.write !== undefined || t.known?.list !== undefined;
/** `CAST` した時の文字。 */
export const textOf = (s: Sample): string => s.text ?? (typeof s.want === 'string' ? s.want : String(s.want));

/** 親子のキーに使う型（表で親子を結ぶ要件 FR-202 を持つ行）。値は 2 つで、それぞれに子が 1 行ある。 */
const keysOf = (d: Dialect): readonly string[] => INSTANCES.filter((i) => i.dialect === d && i.verifiesTargets.includes('FR-202')).map((i) => i.name);
export const KEY_TYPES: Readonly<Record<Dialect, readonly string[]>> = { postgres: keysOf('postgres'), mysql: keysOf('mysql'), sqlite: keysOf('sqlite') };

// ── 型ごとの軸（比べる条件・NOT NULL・一意の列）に使う行と、値の順 ──
const plain = (t: TypeRow): boolean => !t.declared.endsWith('[]') && !isApart(t);
/** どの言語でも同じ値になる見本。 */
export const sameOf = (t: TypeRow): readonly Sample[] => t.samples.filter((s) => s.perLang === undefined);
export const arraysOf = (d: Dialect): readonly TypeRow[] => typesOf(d).filter((t) => t.declared.endsWith('[]'));
/** 1 行にまとめて読み書きする型。 */
export const plainOf = (d: Dialect): readonly TypeRow[] => typesOf(d).filter((t) => plain(t) && sameOf(t).length > 0);
/** DB が `=` で比べられない型と、比べても元の値にならない型。 */
const unequal = (t: TypeRow): boolean => t.ddl === 'JSON' || (t.on === 'mysql' && t.ddl === 'FLOAT');
/** 値を条件に書ける型。 */
export const comparedOf = (d: Dialect): readonly TypeRow[] => plainOf(d).filter((t) => t.ddl !== 'JSON');
/** 一意の列にできる型。 */
export const uniqueOf = (d: Dialect): readonly TypeRow[] => plainOf(d).filter((t) => !unequal(t) && !(d === 'mysql' && t.ddl === 'TEXT'));
/** 必ず値の在る列の型（`NOT NULL`）。 */
export const requiredDdl = (t: TypeRow): string => `${t.ddl.replace(/ NULL$/, '')} NOT NULL`;
export const isText = (t: TypeRow): boolean => ['TEXT', 'VARCHAR', 'CHAR', 'CHARACTER', 'CHARACTER VARYING', 'CLOB'].includes(t.declared) && !/^(ENUM|SET)/.test(t.ddl);

/** 日付・時刻の文字を、DB の順に並ぶ文字にする。 */
const moment = (s: string): string => {
  if (s === '-infinity') return '0';
  if (s === 'infinity') return '9';
  const [, minus, head, rest] = /^(-?)(\d+)(.*)$/.exec(s)!;
  return minus === '-' || s.endsWith(' BC') ? `1${s}` : `5${head.padStart(6, '0')}${rest}`;
};
/** 小数の文字を、桁を揃えた整数にする。NaN は、どの数より大きい。 */
const digits = (s: string): bigint => {
  if (s === 'NaN') return 10n ** 200n;
  const [, minus, whole, part = ''] = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s.replace(/[$,]/g, ''))!;
  const n = BigInt(whole + part.padEnd(40, '0'));
  return minus === '-' ? -n : n;
};
/** 値の順。文字の順は DB の照合順序で変わるので、持たない。 */
export function rankOf(t: TypeRow): ((v: Value) => string | number | bigint) | undefined {
  if (isText(t) || t.declared === 'TEXT' || t.declared.startsWith('JSON')) return undefined;
  if (['DECIMAL', 'NUMERIC', 'MONEY'].includes(t.declared)) return (v) => digits(String(v));
  if (['DATE', 'TIME', 'TIMESTAMP', 'TIMESTAMPTZ', 'DATETIME'].includes(t.declared)) return (v) => moment(String(v));
  return (v) => (typeof v === 'boolean' ? Number(v) : (v as string | number | bigint));
}

// 宣言できる型は、どれも表に 1 行は要る。
const DECLARABLE = new Set([...readFileSync(join(process.cwd(), 'src', 'scp', 'coltype.ts'), 'utf8').matchAll(/^ +case '([A-Z][^']*)':$/gm)].map((m) => m[1]));
const absent = [...DECLARABLE].filter((t) => !TYPES.some((row) => row.declared === t));
if (DECLARABLE.size === 0 || absent.length > 0) throw new Error(`value-type: no row for the declarable types ${absent.join(', ')}`);
