/** 6 項目の細目。表の欄は、ここに書いた細目の試験が全部成功した時だけ ○ になる。 */
import { type Dialect, type Except, type Item, type Lang } from './model';

export interface Detail {
  readonly name: string;
  /** 省くと 3 つの DB。限る時は、外れた DB の理由を `why` に書く。 */
  readonly on?: readonly Dialect[];
  readonly why?: string;
  /** その driver に無い機能と、その理由。 */
  readonly except?: Except;
  /** 表に添える、試験の範囲の外にした使い方と、その理由。 */
  readonly note?: Readonly<Partial<Record<Lang, string>>>;
}
const SERVERS: readonly Dialect[] = ['postgres', 'mysql'];
const ONE_SQLITE: Except = { 'ts/sqlite': '渡した 1 つの接続だけを使う' };
/** 引数の型が、無い一覧を受け取らない言語。 */
export const NO_NULL_LIST: Except = { ts: '引数の型が一覧で、null を渡せない', py: '引数の型が一覧で、null を渡せない', rust: '引数の型が Vec で、無い一覧を渡せない', php: '引数の型が array で、null を渡せない' };

/** 宣言できる全部の型（`src/scp/coltype.ts`）。型ごとに、読み・書き・検索が成功しなければ ○ にしない。 */
const TYPE_NAMES: Readonly<Record<Dialect, readonly string[]>> = {
  sqlite: ['INTEGER', 'BIGINT', 'REAL', 'DECIMAL', 'NUMERIC', 'TEXT', 'VARCHAR', 'UUID', 'BOOLEAN', 'DATE', 'DATETIME', 'TIMESTAMP', 'TIMESTAMPTZ', 'TIME', 'JSON'],
  postgres: [
    'SMALLINT', 'INTEGER', 'BIGINT', 'REAL', 'DOUBLE', 'DECIMAL', 'NUMERIC', 'MONEY', 'TEXT', 'VARCHAR', 'CHAR', 'UUID', 'BOOLEAN', 'DATE', 'TIMESTAMP', 'TIMESTAMPTZ', 'TIME', 'JSON', 'JSONB',
    'TEXT[]', 'INT[]', 'BIGINT[]', 'NUMERIC[]', 'BOOLEAN[]', 'DOUBLE[]', 'TIMESTAMP[]',
  ],
  mysql: ['TINYINT', 'SMALLINT', 'MEDIUMINT', 'INT', 'BIGINT', 'FLOAT', 'DOUBLE', 'DECIMAL', 'NUMERIC', 'TEXT', 'VARCHAR', 'CHAR', 'UUID', 'BOOLEAN', 'DATE', 'DATETIME', 'TIMESTAMP', 'TIME', 'JSON'],
};
/** 親子のキーにできる型。 */
const KEY_NAMES: Readonly<Record<Dialect, readonly string[]>> = {
  sqlite: ['INTEGER', 'BIGINT', 'NUMERIC', 'TEXT', 'UUID', 'BOOLEAN', 'DATE', 'TIMESTAMP'],
  postgres: ['INTEGER', 'BIGINT', 'NUMERIC', 'TEXT', 'UUID', 'BOOLEAN', 'DATE', 'TIMESTAMP', 'TIMESTAMPTZ'],
  mysql: ['INT', 'BIGINT', 'NUMERIC', 'TEXT', 'UUID', 'BOOLEAN', 'DATE', 'DATETIME'],
};

const DETAILS: Readonly<Record<Item, readonly Detail[]>> = {
  1: [{ name: '宣言した入口の vectors', on: ['sqlite'], why: 'livedb-run が流す' }, { name: '戻り値の形' }, { name: '一覧のままの入口' }, { name: 'upsert' }, { name: 'まとめて書く' }, { name: '件数' }, { name: '同じ子の値' }, { name: 'キーが重なる親' }, { name: '別の列でつなぐ関連' }, { name: '型の違うキー' }, { name: '同じ型のキー' }, { name: 'NULL のキー' }, { name: '関連の上限' }, { name: '生成したコードの中の名前' }, { name: '空の一覧' }, { name: '無い一覧', except: NO_NULL_LIST }, { name: '番号の引数', on: ['postgres'], why: '$N を書けない' }],
  2: [
    { name: '時間帯', on: SERVERS, why: 'セッションの時間帯が無い' }, ...['create', 'createMany（1 件）', 'createMany', 'update', 'updateMany', 'upsert', 'upsert（一覧）'].map((way) => ({ name: `値の往復 ${way}` })),
    { name: '比べる条件' }, { name: 'NOT NULL の列' }, { name: '行を返す書き込み' }, { name: '一意の列のキー' }, { name: '自分で書いた SQL' }, { name: '欄の欠け', on: ['mysql', 'sqlite'], why: '列ごとの配列で渡す', except: { go: '行の欄を省けない', rust: '行の欄を省けない' } },
  ], // 型は detailsOf が足す
  3: [
    { name: '一意' }, { name: '外部キー' }, { name: 'NOT NULL' }, { name: 'CHECK' }, { name: '文法' }, { name: '型違い' }, { name: '2 行以上' }, { name: '0 行' },
    { name: 'やり直しの判定', on: SERVERS, why: 'SQLite の失敗の文面に、番号が入らない' },
  ],
  4: [
    { name: '確定・取り消し' }, { name: '入れ子', except: { 'ts/sqlite': '同期の入口に、ライブラリのトランザクションの口が無い' } }, { name: '読みかけの後の確定' },
    { name: '同時の文', except: { php: '同時に流せない', 'ts/sqlite': '同期なので、同時に流せない' } },
    { name: '外の書き込み' },
    { name: '終わった後の文', except: { 'ts/sqlite': '同期の入口に、ライブラリのトランザクションの口が無い' } },
  ],
  5: [
    { name: '利用者のトランザクション', except: { rust: 'runtime が開いた接続だけを使う', 'py/postgres': '渡す公開の口が無い', 'py/mysql': '渡す公開の口が無い', 'ts/postgres': '渡すのは pool で、始めた接続を渡す口が無い', 'ts/mysql': '渡すのは pool で、始めた接続を渡す口が無い' }, note: { go: '*sql.Tx を渡す。*sql.DB に BEGIN を流す使い方は、どの接続で流れるか決まらないので、対象にしない' } },
    { name: '普通の接続', except: { rust: 'runtime が開いた接続だけを使う', 'py/postgres': '渡す公開の口が無い', 'py/mysql': '渡す公開の口が無い' } },
    { name: '上限 1', on: SERVERS, why: '接続は 1 本', except: { php: 'pool が無い' } },
    { name: '取り消しの後の文', on: SERVERS, why: 'server が無い' },
    { name: '切断の後の復帰', on: SERVERS, why: '切れる接続が無い' },
  ],
  6: [
    { name: 'middleware' }, { name: '読み書きの振り分け', except: ONE_SQLITE }, { name: '名前付きの DB', except: ONE_SQLITE }, { name: '手で書いた入口の行き先', except: ONE_SQLITE },
  ],
};

const BEYOND_INT64 = 'BIGINT UNSIGNED の 2^63 以上の値を、引数の型（64 bit の整数）で渡せない';
const UNSIGNED: Detail['note'] = { go: BEYOND_INT64, rust: BEYOND_INT64, php: BEYOND_INT64 };

/** その DB の、項目の細目。 */
export const detailsOf = (item: Item, dialect: Dialect): readonly Detail[] => [
  ...DETAILS[item],
  ...(item === 2 ? [...TYPE_NAMES[dialect], ...KEY_NAMES[dialect].map((t) => `キー ${t}`)].map((name) => (dialect === 'mysql' && name === 'BIGINT' ? { name, note: UNSIGNED } : { name })) : []),
];
