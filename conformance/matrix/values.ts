/**
 * 型ごとの境界の値。正本は `ssot/instances/value-type.yaml`（Contract `litedbmodel.value-type`）で、ここは読むだけ。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadAll } from 'js-yaml';
import type { Dialect, Lang, Value } from './model';

/** 1 つの値。`lit` は DDL の seed に書く SQL の定数、`text` は DB が文字列にした時の値（省くと `want` から作る）。 */
export interface Sample {
  readonly lit: string;
  readonly want: Value;
  readonly text?: string;
  readonly perLang?: Readonly<Record<Lang, Value>>;
  /** この値の行は、読むと失敗する（要素に NULL の無い一覧に NULL が在る時）。 */
  readonly fails?: boolean;
}

export interface TypeRow {
  /** 列の名前。入口の名前にもなる。 */
  readonly name: string;
  readonly on: Dialect;
  /** `CREATE TABLE` の型。 */
  readonly ddl: string;
  /** モデルが宣言する型。 */
  readonly declared: string;
  /** 列の宣言（`@column.<column>()`）と、その値の TypeScript の型。 */
  readonly column: string;
  readonly ts: string;
  /** DB が、この宣言の値を書く事と条件にする事を断る列。 */
  readonly readOnly?: boolean;
  readonly samples: readonly Sample[];
}

/** 表の値の書き方。整数は YAML の数の範囲を超えるので、どの種類も文字列で持つ。 */
interface Written {
  readonly kind: 'null' | 'bool' | 'int' | 'float' | 'string' | 'list';
  readonly text: string;
  /** 配列の列の値の要素（kind が list の時）。 */
  readonly items?: readonly Written[];
}

interface Instance {
  readonly dialect: Dialect;
  readonly name: string;
  readonly ddl: string;
  readonly declared: string;
  readonly readOnly?: boolean;
  readonly samples: readonly { readonly lit: string; readonly want: Written; readonly text?: string; readonly perLang?: Readonly<Record<Lang, Written>>; readonly fails?: boolean }[];
  readonly verifiesTargets: readonly string[];
}

const FAMILIES: ReadonlyArray<readonly [string, string, readonly string[]]> = [
  ['bigint', 'bigint', ['TINYINT', 'SMALLINT', 'MEDIUMINT', 'INT', 'INTEGER', 'BIGINT']],
  ['float', 'Float', ['REAL', 'FLOAT', 'DOUBLE']],
  ['decimal', 'string', ['DECIMAL', 'NUMERIC']],
  ['text', 'string', ['TEXT', 'VARCHAR', 'CHAR']],
  ['boolean', 'boolean', ['BOOLEAN']],
  ['date', 'string', ['DATE']],
  ['datetime', 'string', ['DATETIME', 'TIMESTAMP', 'TIMESTAMPTZ', 'TIME']],
  ['uuid', 'string', ['UUID']],
  ['json', 'string', ['JSON', 'JSONB']],
  ['stringArray', 'string[]', ['TEXT[]']],
  ['intArray', 'bigint[]', ['INT[]']],
  ['bigintArray', '(bigint | null)[]', ['BIGINT[]']],
  ['numericArray', '(Float | null)[]', ['NUMERIC[]', 'DOUBLE[]']],
  ['booleanArray', '(boolean | null)[]', ['BOOLEAN[]']],
  ['datetimeArray', '(string | null)[]', ['TIMESTAMP[]']],
];

const familyOf = (declared: string): readonly [string, string] => {
  const found = FAMILIES.find(([, , types]) => types.includes(declared));
  if (found === undefined) throw new Error(`value-type: no column decorator for the declared type ${declared}`);
  return [found[0], found[1]];
};

const valueOf = ({ kind, text, items }: Written): Value =>
  kind === 'list' ? (items ?? []).map(valueOf) :
  kind === 'null' ? null : kind === 'bool' ? text === 'true' : kind === 'int' ? BigInt(text) : kind === 'float' ? Number(text) : text;

const sampleOf = ({ lit, want, text, perLang, fails }: Instance['samples'][number]): Sample => ({
  ...(fails === true ? { fails } : {}),
  lit,
  want: valueOf(want),
  ...(text === undefined ? {} : { text }),
  ...(perLang === undefined ? {} : { perLang: Object.fromEntries(Object.entries(perLang).map(([lang, v]) => [lang, valueOf(v)])) as Record<Lang, Value> }),
});

// 表は、matrix の置き場から引く（束ねた後の場所に依らない）。
const INSTANCES = loadAll(readFileSync(join(process.env.MATRIX_HOME ?? join(process.cwd(), 'conformance', 'matrix'), '..', '..', 'ssot', 'instances', 'value-type.yaml'), 'utf8')) as Instance[];

/** 宣言できる全部の型（`src/scp/coltype.ts`）と、その境界の値。 */
export const TYPES: readonly TypeRow[] = INSTANCES.map((i) => {
  const [column, ts] = familyOf(i.declared);
  return { on: i.dialect, name: i.name, ddl: i.ddl, declared: i.declared, column, ts, readOnly: i.readOnly, samples: i.samples.map(sampleOf) };
});

export const typesOf = (d: Dialect): readonly TypeRow[] => TYPES.filter((t) => t.on === d);
/** 値そのもので探せる列か。一覧の列は探す入口を持たず、`json()` の列は比べられない（生成が失敗する）。 */
export const isCompared = (t: TypeRow): boolean => !t.declared.endsWith('[]') && !t.declared.startsWith('JSON');
/** `CAST` した時の文字。 */
export const textOf = (s: Sample): string => s.text ?? (typeof s.want === 'string' ? s.want : String(s.want));

/** 親子のキーに使う型（表で親子を結ぶ要件 FR-030 を持つ行）。値は 2 つで、それぞれに子が 1 行ある。 */
const keysOf = (d: Dialect): readonly string[] => INSTANCES.filter((i) => i.dialect === d && i.verifiesTargets.includes('FR-030')).map((i) => i.name);
export const KEY_TYPES: Readonly<Record<Dialect, readonly string[]>> = { postgres: keysOf('postgres'), mysql: keysOf('mysql'), sqlite: keysOf('sqlite') };
