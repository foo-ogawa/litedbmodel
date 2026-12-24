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

/** 失敗。書いた欄だけを照らす。`message` は、含まれていればよい文。 */
export interface Failure {
  /** `sqlFailureOf`（言語ごとの同じ口）が返す種類。 */
  readonly kind?: string;
  readonly constraint?: string;
  /** 生成コードの失敗の code、またはエラーの型の名前。 */
  readonly code?: string;
  readonly message?: string;
}

/** 1 つの手順に期待する事。`perLang` は、言語で値が違うと決めた物（MySQL の FLOAT の 6 桁を超える値）だけに使う。 */
export type Expect =
  | { readonly value: Value }
  /** 順が決まらない一覧（PostgreSQL の、複数行を書いて返す文）。 */
  | { readonly anyOrder: readonly Value[] }
  | { readonly fails: Failure }
  | { readonly perLang: Readonly<Record<Lang, Value>> };

export type Step =
  /** 生成コードの入口を呼ぶ。書き込みは、1 つずつトランザクションに入れて呼ぶ（`cases.ts`）。`outside` は、入れずに呼ぶ。 */
  | { readonly do: 'call'; readonly entry: string; readonly input: Input; readonly expect: Expect; readonly outside?: true }
  /** 手で書いた文。`expect` を省くと、成功だけを確かめる。 */
  | { readonly do: 'sql'; readonly sql: string; readonly expect?: Expect }
  /** DB の状態を、文字列にして読む。 */
  | { readonly do: 'query'; readonly sql: string; readonly expect: Expect }
  /** トランザクション。`end` が `rollback` なら、最後に例外を投げて取り消す。`connection` は、名前付きの DB で開く時。`refused` は、本体を流さずに断られる時。 */
  | { readonly do: 'tx'; readonly steps: readonly Step[]; readonly end: 'commit' | 'rollback'; readonly connection?: string; readonly refused?: true; readonly expect?: Expect }
  /** 利用者が、自分の接続で始めて終えるトランザクション。中の手順は、その接続で流す。 */
  | { readonly do: 'ownTx'; readonly steps: readonly Step[]; readonly end: 'commit' | 'rollback' }
  /** middleware を登録して手順を流す。通った文の最初の語を、順に `sees` と照らす。`refuse` の語で始まる文は、middleware が断る。 */
  | { readonly do: 'watch'; readonly steps: readonly Step[]; readonly sees: readonly string[]; readonly refuse?: string }
  /** 直前に終わったトランザクションの本体に渡された ctx で、入口を呼ぶ。 */
  | { readonly do: 'after'; readonly entry: string; readonly input: Input; readonly expect: Expect }
  /** 一覧の 1 行目の親子の子（`field`）の `column` を書き換え、2 行目の同じ列を返す。同じ子を 2 つの親が持つ時、値が別かが分かる。 */
  | { readonly do: 'share'; readonly entry: string; readonly input: Input; readonly field: string; readonly column: string; readonly expect: Expect }
  /** 同時に呼ぶ。`expect` は 1 つずつ。 */
  | { readonly do: 'together'; readonly calls: readonly { readonly entry: string; readonly input: Input; readonly expect: Expect }[] };


/** その driver に無い機能と、その理由。言語か、言語と DB の組で書く。 */
export type Except = Readonly<Partial<Record<Lang | `${Lang}/${Dialect}`, string>>>;
export const exceptOf = (except: Except | undefined, lang: Lang, dialect: Dialect): string | undefined => except?.[lang] ?? except?.[`${lang}/${dialect}`];

/** 表の 6 項目。 */
export const ITEMS = ['読み書き', '値', '失敗', 'トランザクション', '入口・pool・復帰', 'middleware・振り分け'] as const;
export type Item = 1 | 2 | 3 | 4 | 5 | 6;

export interface Case {
  readonly id: string;
  readonly item: Item;
  /** 項目の中の細目（`coverage.ts` の名前）。 */
  readonly detail: string;
  /** この手順が確かめる要件（`ssot/instances` の ID）。`@verifies FR-101` の形で書く。 */
  readonly verifies?: string;
  /** 省くと 3 つの DB。 */
  readonly on?: readonly Dialect[];
  /** その driver に無い機能。 */
  readonly except?: Except;
  /** 今は失敗すると分かっている言語と、その理由。流して、失敗を確かめる。成功したら、印を外すまで表は失敗になる。 */
  readonly known?: Except;
  /** 読み取り用・書き込み用と、名前付きの DB（main）の読み取り用・書き込み用を、別々の DB につなぐ（`routes.ts`）。 */
  readonly routes?: true;
  /** 利用者が、driver の普通の作り方で開いた接続を渡す。 */
  readonly plain?: true;
  /** 接続の上限。書くと、この手順だけの pool を作る。 */
  readonly maxPool?: number;
  readonly steps: (dialect: Dialect) => readonly Step[];
}

export const value = (v: Value): Expect => ({ value: v });
export const fails = (f: Failure): Expect => ({ fails: f });
export const call = (entry: string, input: Input, expect: Expect): Step => ({ do: 'call', entry, input, expect });
export const sql = (text: string): Step => ({ do: 'sql', sql: text });
export const query = (text: string, rows: Value): Step => ({ do: 'query', sql: text, expect: value(rows) });
export const tx = (steps: readonly Step[], end: 'commit' | 'rollback' = 'commit', expect?: Expect, connection?: string): Step => ({ do: 'tx', steps, end, ...(expect === undefined ? {} : { expect }), ...(connection === undefined ? {} : { connection }) });

/** 読み取りだけの手順を流し、DB に届いた文の数も照らす。view の最初の文は WITH で始まる。 */
export const selects = (count: number, steps: readonly Step[], first = 'SELECT'): Step => ({ do: 'watch', steps, sees: Array.from({ length: count }, (_, i) => (i === 0 ? first : 'SELECT')) });
export const ownTx = (steps: readonly Step[], end: 'commit' | 'rollback'): Step => ({ do: 'ownTx', steps, end });

/** まとめて書く入口の引数。PostgreSQL は列ごとの配列、MySQL・SQLite は行の配列。 */
export function batch(dialect: Dialect, rows: readonly { readonly [column: string]: Value }[]): Input {
  if (dialect !== 'postgres') return { rows };
  return Object.fromEntries(Object.keys(rows[0]).map((c) => [`rows_${c}`, rows.map((r) => r[c])]));
}

// ── 戻り値の形 ──
/** 行を返さない書き込みの要約。`lastInsertRowid` は DB ごとの値なので照らさない。 */
export const wrote = (changes: number): Expect => value({ changes: BigInt(changes) });
/** 「行か null」の入口が返す 1 行。 */
export const one = (row: Value): Expect => value(row);
/** 「行か null」の入口に行が無い時。 */
export const NONE: Expect = value(null);
/** 必ず 1 行の入口が返す行。 */
export const row = (r: Value): Expect => value(r);
/** 件数が決まらない入口が返す一覧。 */
export const rows = (...r: readonly Value[]): Expect => value(r);
export const anyOrder = (...r: readonly Value[]): Expect => ({ anyOrder: r });
