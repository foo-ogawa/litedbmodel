/**
 * 型ごとの境界の値。正本は `ssot/instances/value-type.yaml`（Contract `litedbmodel.value-type`）で、ここは読むだけ。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadAll } from 'js-yaml';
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

/** 表の値の書き方。整数は YAML の数の範囲を超えるので、どの種類も文字列で持つ。 */
interface Written {
  readonly kind: 'null' | 'bool' | 'int' | 'float' | 'string';
  readonly text: string;
}

interface Instance {
  readonly dialect: Dialect;
  readonly name: string;
  readonly ddl: string;
  readonly declared: string;
  readonly samples: readonly { readonly lit: string; readonly want: Written; readonly text?: string; readonly perLang?: Readonly<Record<Lang, Written>> }[];
  readonly verifiesTargets: readonly string[];
}

const FAMILIES: ReadonlyArray<readonly [() => PropertyDecorator, readonly string[]]> = [
  [() => column.bigint() as PropertyDecorator, ['TINYINT', 'SMALLINT', 'MEDIUMINT', 'INT', 'INTEGER', 'BIGINT']],
  [() => column.number() as PropertyDecorator, ['REAL', 'FLOAT', 'DOUBLE']],
  [() => column.decimal() as PropertyDecorator, ['DECIMAL', 'NUMERIC']],
  [() => column.text() as PropertyDecorator, ['TEXT', 'VARCHAR', 'CHAR']],
  [() => column.boolean() as PropertyDecorator, ['BOOLEAN']],
  [() => column.date() as PropertyDecorator, ['DATE']],
  [() => column.datetime() as PropertyDecorator, ['DATETIME', 'TIMESTAMP', 'TIMESTAMPTZ', 'TIME']],
  [() => column.uuid() as PropertyDecorator, ['UUID']],
  [() => column.json() as PropertyDecorator, ['JSON']],
];

const familyOf = (declared: string): (() => PropertyDecorator) => {
  const found = FAMILIES.find(([, types]) => types.includes(declared));
  if (found === undefined) throw new Error(`value-type: no column decorator for the declared type ${declared}`);
  return found[0];
};

const valueOf = ({ kind, text }: Written): Value =>
  kind === 'null' ? null : kind === 'bool' ? text === 'true' : kind === 'int' ? BigInt(text) : kind === 'float' ? Number(text) : text;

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
}));

export const typesOf = (d: Dialect): readonly TypeRow[] => TYPES.filter((t) => t.on === d);
/** `CAST` した時の文字。 */
export const textOf = (s: Sample): string => s.text ?? (typeof s.want === 'string' ? s.want : String(s.want));

/** 親子のキーに使う型（表で親子を結ぶ要件 FR-202 を持つ行）。値は 2 つで、それぞれに子が 1 行ある。 */
const keysOf = (d: Dialect): readonly string[] => INSTANCES.filter((i) => i.dialect === d && i.verifiesTargets.includes('FR-202')).map((i) => i.name);
export const KEY_TYPES: Readonly<Record<Dialect, readonly string[]>> = { postgres: keysOf('postgres'), mysql: keysOf('mysql'), sqlite: keysOf('sqlite') };
