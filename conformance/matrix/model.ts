/**
 * 5 言語 × 3 つの DB の表（matrix）の、手順の書き方。
 *
 * 手順と期待値は `cases.ts`・`values.ts` の 1 か所だけにある。5 言語の実行役（`exec/`）は、手順を流して起きた事を
 * 1 行ずつ書き出すだけで、期待値を持たない。照らし合わせは `report.ts` が 1 か所で行う。
 */
export type Dialect = 'sqlite' | 'postgres' | 'mysql';
export type Lang = 'ts' | 'go' | 'rust' | 'py' | 'php';
export const DIALECTS: readonly Dialect[] = ['sqlite', 'postgres', 'mysql'];
export const LANGS: readonly Lang[] = ['ts', 'go', 'rust', 'py', 'php'];

/** 値。整数は `bigint`、小数は `number` で書く。5 言語の実行役も、この 2 つを分けて書き出す。 */
export type Value = null | boolean | bigint | number | string | readonly Value[] | { readonly [field: string]: Value };
export type Input = Readonly<Record<string, Value>>;

/** 1 つの手順に期待する事。`perLang` は、言語で値が違うと決めた物（MySQL の FLOAT の 6 桁を超える値）だけに使う。 */
export type Expect = ExpectOf & {
  /** この言語では、呼び出しが失敗する（docs/usage.md の限りの表に在る物）。失敗しなくなったら、照らし合わせが知らせる。 */
  readonly failsFor?: readonly Lang[];
};
type ExpectOf =
  /** `tsFind` は列の名前。書くと、TypeScript は `value` でなく、同じ行を `find()` で読んだ値と比べる（生成コードが DBModel を返すため）。 */
  | { readonly value: Value; readonly tsFind?: string }
  | { readonly fails: true }
  | { readonly perLang: Readonly<Record<Lang, Value>> };

export type Step =
  /** 生成コードの入口を呼ぶ。 */
  | { readonly do: 'call'; readonly entry: string; readonly input: Input; readonly expect: Expect }
  /** DB の状態を、文字列にして読む。 */
  | { readonly do: 'query'; readonly sql: string; readonly expect: Expect }
  /** トランザクション。書き込みは、1 つずつ入れて呼ぶ（`cases.ts`）。 */
  | { readonly do: 'tx'; readonly steps: readonly Step[] };

export interface Case {
  readonly id: string;
  /** この手順が確かめる要件（`ssot/requirements` の ID）。`@verifies FR-027` の形で書く。 */
  readonly verifies?: string;
  /** 省くと 3 つの DB。 */
  readonly on?: readonly Dialect[];
  readonly steps: (dialect: Dialect) => readonly Step[];
}

export const value = (v: Value): Expect => ({ value: v });
export const FAILS: Expect = { fails: true };
export const call = (entry: string, input: Input, expect: Expect): Step => ({ do: 'call', entry, input, expect });
export const query = (text: string, rows: Value): Step => ({ do: 'query', sql: text, expect: value(rows) });
export const tx = (steps: readonly Step[]): Step => ({ do: 'tx', steps });

/** 行を返さない書き込みは、何も返さない。 */
export const WROTE: Expect = value(null);
/** 件数が決まらない入口が返す一覧。 */
export const rows = (...r: readonly Value[]): Expect => value(r);
