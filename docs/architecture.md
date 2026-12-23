# litedbmodel v2 アーキテクチャ仕様 — SCP / 多言語 CQRS

litedbmodel v2 は **behavior-contracts（bc）の汎用 SCP レイヤを consume する SQL バックエンド** である。
graphddb（DynamoDB バックエンド）と同型で、差分は **SQL 方言のコンパイルと実行の層だけ**。本書はその
確定アーキテクチャの正式仕様であり、記述はすべて実装に対して裏取りされている（節ごとに
`` `symbol` (`file`) `` の形でコードを引用する）。コードが SoT であり、本書が食い違ったらコードを正とする。

対象言語は **TypeScript + Rust + Python + Go + PHP の5言語 parity**。方言は **PostgreSQL / MySQL / SQLite**。

> **本書の節番号はコードから参照される。** `src/scp/**` の複数ファイルが `spec §1` / `spec §4.1` /
> `spec §5` / `spec §6` / `spec §8` / `spec §10` / `spec §11` / `spec §13` を doc-comment とエラーメッセージ
> で引用している（`` `scripts/check-spec-refs.mjs` `` がその整合を機械検証する — §10）。節を renumber しない。

---

## 0. 要約（TL;DR）

- litedbmodel v2 は **新しい DSL を作らない**。bc の Behavior / Component / Port / Wire + Expression IR +
  runtime-core を consume する **SQL バックエンド consumer** になる。
- **コンパイル経路は1本**（§9）。ORM ユーザはデコレータでモデルと **宣言エンドポイント**（SQL を書かない）
  を書き、`` `emitBehaviorModule` (`src/scp/emit/emitter.ts`) `` が **SCP 制限 TS**（`@behavior static`
  メソッドが、文ごとの `@leaf` を呼ぶ形）へ lowering し、`bc generate --from` がそれを読んで
  go / rust / py / php / ts の native モジュールを生成する。部品の関数を呼ぶコードは bc が自動生成する。
- **生成コードと DB の間にあるのは、各言語の部品（runtime）だけ**。部品は SQL と値を普通の引数で受け、接続の選択・
  middleware・行の受け取り・driver の違いの吸収を担う（§10.1〜§10.6）。どの関数をどの引数で呼ぶかは、
  文ごとの `@leaf` の宣言に書く（§9）。
- 形が実行時にしか決まらない **真のアドホッククエリ**（`find({ where })`）は静的 SQL を持たないので、
  codegen 経路ではなく **v1 命令パス**で走る（§9）。
- litedbmodel は **可搬 IR ドキュメントを emit しない**（§8）。方言は TS 側で一度だけ解決され、方言別の
  SQL が emit 時に SCP 制限 TS へ焼き込まれる。
- **多言語 conformance** は「方言 3 × 言語 5」の格子を **3 + 5** に分解する（§10）。
- v2.0 系は破壊的変更。v1.x はメンテブランチ `v1.x` で保全。

---

## 1. 位置づけ — litedbmodel は SCP の SQL バックエンド consumer

behavior-contracts は SCP を **汎用化**し、consumer が差し込む拡張点を確定させている。litedbmodel v2 は
graphddb と並ぶ SQL backend の consumer である。`` `src/scp/index.ts` `` の先頭が公開サーフェスを4点に
確定している（`litedbmodel supplies exactly four things and nothing else`）:

1. **lowering** — `` `emitBehaviorModule` (`src/scp/emit/emitter.ts`) ``。宣言エンドポイントを、`bc generate --from`
   が読む SCP 制限 TS にする。文は 1 つずつ `@leaf` として宣言し、各言語が呼ぶ部品の関数を名指しする（§9）。
2. **生成した TS モジュールが動く場所** — `` `SqlRuntime` / `AsyncSqlRuntime` (`src/scp/runtime.ts`) `` と、列を読む関数
   （`src/scp/fields.ts`）。生成モジュールの `bind(runtime)` / `bindAsync(runtime)` に渡す。
3. **チューニング済み SQL** — `src/scp/makesql` サブツリー（方言別 SELECT / INSERT / UPDATE / DELETE /
   relation / batch ビルダ、v1 ビルダと byte 一致）と、その上の write bundle / transaction plan。
4. **各言語ランタイム** — 実行コンテキスト（接続ルーティング・middleware・transaction）と、driver の違いの吸収
   （値の型・日時の形・エラーの番号・文の書き方・同期か非同期か）。生成した操作では、親子の組み分けと、行を宣言の型の
   完成形にする処理は、生成コードが担う（§10.1）。`DBModel` の API では、ライブラリの中で行う。

**配線は自動**。behavior は TS で宣言され bc がコンパイルし、言語別の手配線は「ハーネスが、上の部品を束ねて
生成メソッドを呼ぶ」部分だけ。**ランタイム IR も、プログラム的コンパイルも、ランタイム behavior
ディスパッチも、このパッケージには存在しない**（`src/scp/index.ts`）。

**litedbmodel v2 が実装する拡張点（これ以外は bc から得る）:**

| 拡張点 | litedbmodel v2 での中身 |
|---|---|
| **Leaf** | codegen 経路は、文ごとの `@leaf` の宣言（`src/scp/emit/direct.ts`。§9）。ランタイム経路は `makeSQL(sql, params, skip?)`（bc catalog leaf。`src/scp/makesql/makesql.ts`。§8） |
| **Authoring** | デコレータ付きモデル + 宣言エンドポイント（`src/scp/emit/endpoint.ts`）→ SCP 制限 TS |
| **Backend Compile** | 宣言エンドポイント → 方言 SQL テキスト + `?` パラメータ（`src/scp/makesql`）。`?`→`$N` は runtime 最終1パス |
| **Handler** | catalog leaf → driver 実行 + 行→論理モデル assembly（`src/scp/makesql/handler.ts`） |
| **Error Mapping** | driver エラー → SCP Failure（`src/scp/errors.ts`） |

---

## 2. 利用モード（authoring サーフェス）

### 2.1 モデル定義（デコレータ）

`@model(table)` / `@column(...)` で物理対応を宣言する（v1 継承）。結果は **typed-object**（DBModel
インスタンスではない・§4 / §12）。列型は SQL 型を SoT とする（§4.1）。

```ts
@model('posts')
export class PostModel extends DBModel {
  @column.number({ primaryKey: true }) id!: number;
  @column.number() author_id!: number;
  @column.text() title!: string;

  @belongsTo(() => [Post.author_id, User.id]) declare author: User | null;
}
export const Post = PostModel.asModel();
```

### 2.2 宣言エンドポイント（抽象 API・SQL を書かない）

静的に形が決まるクエリは **宣言エンドポイント**として書く。エンドポイントの語彙は
`` `Endpoint` (`src/scp/emit/endpoint.ts`) `` が確定させており、**SQL を一切含まない**: 述語はモデルの
**列**と**パラメータ**を名指し、relation は `@hasMany`/`@belongsTo`/`@hasOne` プロパティを名指し、書込は
束ねる列を名指す。方言 SQL は emitter が `makesql` ビルダから生成し、パラメータ型はモデルの `@column`
メタから解決する（手書きしない）。

宣言できるエンドポイント種別は **7つに閉じている**（`Endpoint` union）:
`read` / `create` / `update` / `delete` / `createMany` / `updateMany` / `deleteMany`。

<!--@embedoc:code_snippet file="src/scp/emit/endpoint.ts" block_start="export type Endpoint =" block_end="DeleteManyEndpoint;"-->
```ts
export type Endpoint =
  | ReadEndpoint
  | CreateEndpoint
  | UpdateEndpoint
  | DeleteEndpoint
  | CreateManyEndpoint
  | UpdateManyEndpoint
  | DeleteManyEndpoint;
```
<!--@embedoc:end-->

述語（`Predicate` union）は列 op パラメータ比較（`ComparePredicate`）、IN リスト（`InPredicate`）、
複合キー IN（`TupleInPredicate`）、NULL 判定（`NullPredicate`）、相関 EXISTS（`ExistsPredicate`）、
型付きサブクエリ（`SubqueryPredicate`）。`ComparePredicate.optional` を立てた述語だけが **SKIP メンバー**
になる（§8）。

```ts
// 宣言エンドポイントの集合 = 1つの emit された @behavior クラス（EndpointSet）
const PostQueries: EndpointSet = {
  search: {
    kind: 'read',
    model: Post,
    where: [
      { column: 'author_id', op: 'eq', param: 'authorId' },
      { column: 'status', op: 'eq', param: 'status', optional: true }, // optional → SKIP メンバー
      { column: 'created_at', op: 'ge', param: 'since' },
    ],
    order: 'created_at DESC',
    limit: { param: 'limit' },
    with: ['author'],           // relation は宣言 select（batch, N+1-free）
  },
  createPost: {
    kind: 'create',
    model: Post,
    values: [{ column: 'author_id', param: 'authorId' }, { column: 'title', param: 'title' }],
    returning: ['id', 'title'],
  },
};
```

### 2.3 TS 直接利用（公開 API・eager）

従来どおり公開 API を直接呼ぶ。静的に宣言したエンドポイントは codegen 経路（§9）に載るが、形が実行時に
しか決まらない **真のアドホッククエリ**（`find({ where: { age: { gt: x } } })`）は静的 SQL を持たないので
**v1 命令パス**で走る（`Endpoint` の doc-comment: `an ad-hoc find({ where }) has no static SQL and
runs the v1 imperative path`）。複数文をまたぐ書込の原子性は利用者が `DBModel.transaction(fn)` で明示的に
束ねる（§6）。

### 2.4 多言語利用（生成物を各言語 runtime で）

`bc generate` が publish した native モジュールを、各言語の薄い runtime（bc runtime-core + litedbmodel
SQL runtime）が読み、**同一 SQL・同一結果**を実行する。生成エントリは authored メソッドの 1:1 写像で、
宣言クラスが名前空間・引数がその順の位置引数（シグネチャ直呼び）。Go は先頭に、実行コンテキストを持つ
`context.Context` を取る:

```go
rows, err := postqueries.CreatePost(ctx, 7, "title") // ctx = litedbmodel_runtime.BindLeafTransport(execCtx, "postgres")
```

---

## 3. レイヤ構成

```
デコレータ付きモデル + 宣言エンドポイント（SQL なし）        ← src/decorators.ts + src/scp/emit/endpoint.ts
   ↓  emitBehaviorModule（lowering）                        ← src/scp/emit/emitter.ts
SCP 制限 TS: @behavior static メソッドが、文ごとの @leaf を呼ぶ（方言 SQL は makesql で焼き込み済み）
   ↓  bc generate --from
go / rust / py / php / ts native モジュール（部品の関数を直接呼ぶ）
   ↓  実行時
薄い Runtime: 文の実行・接続・middleware・driver の違いの吸収 — §9/§10
```

**汎用（behavior-contracts）と SQL backend（litedbmodel）の分界:**

| 汎用（behavior-contracts） | SQL backend（litedbmodel v2） |
|---|---|
| Component-graph IR 構造 / Execution Plan / Expression IR 評価 | 方言 SQL の Backend Compile（`src/scp/makesql`） |
| `runBehavior` / `evaluateExpression` / `validateEnvelope` / codegen 基盤 | catalog leaf handler + 行→論理モデル assembly（`src/scp/makesql/handler.ts`） |
| conformance runner 基盤（言語軸） | 方言別 SQL 生成（§13 の closeable convention 含む）・driver の値の違いの吸収・接続/プール/tx |

---

## 4. モデル定義

- `@model(table)` / `@column(...)` で物理対応（v1 継承）。読み出し結果は **typed-object**（own props は
  データのみ・DBModel インスタンスではない。`src/scp/typed-object.ts`）。
- 論理モデル ↔ 物理配置（table/column/PK/index）はモデル定義が吸収する。

### 4.1 型システム（SQL 型ベース・SSoT）

litedbmodel は SQL バックエンド consumer なので **列型は SQL 型を SoT とする**（TS の `number` は
INTEGER/REAL を区別できないため型の権威にしない）。型は `schema.sql`（DDL）から確定し、typed codegen
（bc typed-raw 脱 box）の `outType` 注記に使う。**曖昧/未知は error（no-assume・no-fallback）** — 既定値へ
潰さない。変換は `` `sqlTypeToBcScalar` (`src/scp/coltype.ts`) `` が SSoT。

**SQL 型 → bc outType スカラ（正規対応表・`sqlTypeToBcScalar`）**

| SQL 型 | bc outType | 備考 |
|---|---|---|
| INTEGER / INT / BIGINT / SMALLINT / TINYINT / SERIAL 系 | `int` | int は既定 **64bit**。狭いサイズ制限は列制約で表現し別型にしない |
| REAL / FLOAT / DOUBLE | `float` | int と real は明確に分離 |
| DECIMAL / NUMERIC / MONEY | `string` | 精度保持のため文字列表現 |
| TEXT / VARCHAR / CHAR / CHARACTER (VARYING) / CLOB / UUID | `string` | |
| BOOLEAN / BOOL | `bool` | |
| DATE / TIMESTAMP / TIMESTAMPTZ / DATETIME / TIME | `string` | 一旦 string（bc の date scalar は未導入）。DB は行ごとに別 TZ を保存しない |
| JSON / JSONB | `string` | 表現は JSON テキスト＝文字列 |

nullability は基底スカラと直交する（`` `sqlTypeIsNotNull` (`src/scp/coltype.ts`) ``）: `NOT NULL` 列は
読みセルが非 null 確定なので `opt` ラップ無しの生スカラ、既定は nullable。

**TS 読み出しの materialization（`sqlTypeToMaterializeClass` / `materializeCell`）**

bc outType（可搬型）に加え、TS/driver の読み経路では `int`/`date`/`bool` を正確な JS 形へ矯正する
（JS `number` は i64 を保持できず、driver は `string` outType に反する `Date`/`0|1` を返し得るため）。
クラスは `` `MaterializeClass` (`src/scp/coltype.ts`) ``:

- `int`（INTEGER / INT / SMALLINT / TINYINT / MEDIUMINT / BIGINT / INT2 / INT4 / INT8 / SERIAL 系）→
  **JS `bigint`**（checked i64）。bc の整数型は `int` 1 つなので幅で分けない（幅は列制約であって別の読み型
  ではない）。driver が返す `bigint`・整数の10進文字列・安全な整数の `number` を受け、2^53 を超える
  `number`（読み出しの前に精度が失われている）は throw する。
- `date`（DATE / TIMESTAMP / TIMESTAMPTZ / DATETIME / TIME）→ **列自身の文字列**（`string` outType に整合。offset は
  列が持つ時だけ付く。TS も Date にしない）。
- `bool` → JS `boolean`。
- `passthrough`（float / decimal→string / text / json / uuid / 配列列）→ 無変換。配列列は driver の配列
  typeCast が要素を宣言型どおりに解いた JS 配列をそのまま返す（要素の基底型は検証する）。

読み出しは fail-closed の resolver（`` `failClosedMaterializeResolverFromColumnMap` (`src/scp/coltype.ts`) ``）
で常時 de-box され、宣言されていない列は throw する（未型付き列を silent に box しない）。生成コードの欄の読み方は
§10.4 に書く。

**脱 box は READ / WRITE 両方を覆う（codegen 面・§9）**

- **READ**: SELECT projection を行 obj 型へ型付け（`` `deriveReadRow` (`src/scp/makesql/outtype.ts`) ``）→
  bc typed-raw が具体的な行 struct を materialize。
- **WRITE**: 書込出力＝`TransactionResult` の typed shape（`` `deriveWriteOutputType`
  (`src/scp/makesql/writeouttype.ts`) ``）:
  `obj{ committed:bool, executed:arr<string>, shortCircuit:opt<obj{statementId:string, reason:string}>,
  entity:opt<ROW>, returnedRows:opt<arr<arr<ROW>>> }`。ROW は書込対象テーブルの RETURNING 列を **READ と
  同一の列型 resolver**で型付けする。脱 box できない write shape は error（no-assume・no-fallback）。

**規律**: 型が曖昧/未指定なら error。SoT は `schema.sql` の SQL 型（`` `parseSchemaColumnTypes`
(`src/scp/coltype.ts`) `` が DDL を `table → (column → SQL 型)` へパース）。

---

## 5. Relation — Read 系

Relation は **SQL JOIN を既定にしない**（`src/scp/relation.ts` の doc-comment: `Relations are NOT SQL
JOINs by default`）。v1 `LazyRelation` と同型の **staged batch query-composition + object assembly**:
結果ページの親キー集合を集め、dedup した親キーで **ONE batched child SELECT** を撃ち、子行を親へ分配する
（relation エッジごとに1クエリ・N+1 なし）。

- `` `RelationOp` (`src/scp/relation.ts`) `` はモデル `RelationDecl` から **一度だけ**静的 `makeSQL` batch
  SELECT へコンパイルされる（`` `compileRelationOp` (`src/scp/relation.ts`) ``）。PG は元 `LazyRelation` SQL
  と byte 一致（`= ANY(?::type[])`, `CROSS JOIN LATERAL`, `UNNEST`）、MySQL/SQLite は単一 JSON パラメータの
  サーバ側展開（`json_each` / `JSON_TABLE`）。dedup 済みキー配列は **ONE param・静的テキスト**で束ねる
  （プレースホルダ件数展開なし）ので `op.sql` は値非依存で固定。
- 親ごとの上限（`limit`）がある関連は、宣言した列と、親子を結ぶキーの列だけを名指しして読む
  （`` `outputColumns` (`src/scp/makesql/compile-relation.ts`) ``）。
- **2つの読みサーフェスが同一 op を撃つ**（`` `runRelationOp` (`src/scp/relation.ts`) ``）:
  - **宣言 select**（`with: ['author']`）… ページ全体を batch 先読み。
  - **lazy**（`await post.author`）… prototype getter が兄弟集合に同一 op を撃つ
    （`src/scp/typed-object.ts` の非列挙 Symbol batch context）。
- **暴走ガード**: 上限のある関連の子フェッチは、上限と名前（`` `RelationGuard` (`src/scp/limit-config.ts`) ``）を部品に
  渡す。部品は、受け取った子の全部の行数を、親に付ける前に上限と照らし、超えたら `LimitExceededError` を投げる
  （付かない子も数える）。
- **cross-DB relation**: 文が属する DB 名は relation の **target モデル**から解決され
  （`` `connectionOf` (`src/scp/decorator-adapter.ts`) ``）、接続ルーティング（`src/scp/connection-routing.ts`）
  が named connection の reader/writer 対を選ぶ。未登録名は loud（silent に別 DB へ走らせない）。
- **キーの比べ方**（生成コード）: 親子の列が同じ型なら、宣言の型の値をそのまま比べる。DB の照合順序で等しくても、値が
  違えば付かない。NULL はどのキーとも等しくない。列の型が違う時は、`` `keyComparison` (`src/scp/emit/emitter.ts`) `` が
  比べ方を決め、`@behavior` の `nativeCalls` の `compare` に書く。

  | `compare` | 使う組 | 等しい値 |
  |---|---|---|
  | `"number"` | 整数・浮動小数点・真偽どうし | 同じ数。真偽は 1 と 0 |
  | `"text"` | 文字列とほかの型 | 数は、整数なら整数の文字、端数は一番短い 10 進の文字。真偽は `true` と `false` |
  | `"digits"` | 文字列と真偽（MySQL・SQLite） | 真偽は `1` と `0` |

  端数のある浮動小数点と文字列の比べ方を約束するのは、絶対値が 0.0001 以上 1e15 未満で、有効桁が 15 桁までの値。
- ホストオブジェクト化は graphddb と同形の `` `hydrate` (`src/scp/typed-object.ts`) `` factory
  （relation 解決の後・`null` には適用しない）。

---

## 6. 書込 — 単文エンドポイント / バッチ / 手続きトランザクション

書込は宣言エンドポイントとして表現する。ライブラリが関連への波及を自動導出することはしない（波及が要るなら
利用者が書く）。

- **単文書込** — `create` / `update` / `delete`。方言別 SQL は makesql で焼き込まれ、`RETURNING` を宣言
  すれば書込んだ行を返す（MySQL は RETURNING 非対応のため接続アダプタが宣言 PK で再 SELECT する・
  `src/scp/makesql/mysql-returning.ts`）。
- **バッチ書込** — `createMany` / `updateMany` / `deleteMany`。1論理オペレーションが N 個のグループ文を
  生む。バッチ SQL は v1 ビルダから byte-copy し、**gate-free** な transaction plan（`` `deriveBatchPlan`
  (`src/scp/makesql/tx.ts`) ``。`entityFrom` null・全文 `role:'body'`）へ落として、全言語 runtime が同一の
  per-statement tx ループで実行する。書込列順は **canonical（アルファベット）**に正規化される（v2 write 経路
  の SSoT・命令 `DBModel._insert` と一致。`src/scp/makesql/compile-crud.ts` / `src/scp/makesql/tx.ts`）。
- **複数文をまたぐ原子性** — 利用者の `DBModel.transaction(fn)` 手続き境界で束ねる。境界内は
  read-your-writes（未コミット行が同一接続で見える）と rollback を保証するので、「前提の読み → その結果に
  依存する書込 → 例外での短絡」は手で書く（宣言的な gate-first / tx-DAG 導出は持たない）。実行は
  `` `executeTransactionAsync` (`src/scp/makesql/tx.ts`) `` — ランタイムは per-statement のゲート短絡
  primitive（`GateRule`）を運べるが、宣言エンドポイントはゲートを一切 emit しない（batch plan は gate-free）。
- **トランザクションの接続の安全（全言語で同じ振る舞い）**
  - **再試行**: 本体（fn）の失敗のうち、直列化の失敗・deadlock・接続エラーは、新しい接続でトランザクション全体を
    再実行する。**COMMIT の段の接続エラーだけは再試行せず、そのまま投げる**（サーバがコミット済みで応答だけ失われた場合に
    二重に書くのを防ぐ。結果は不明）。COMMIT の段の直列化の失敗・deadlock は再試行する。
  - **決着の時点で未完了の問い合わせ**: 本体が決着（成功・失敗）した時点で、そのトランザクションの接続を通る問い合わせの
    うち未完了の物が 1 件でもあれば（本体が成功していても）、COMMIT せず ROLLBACK し、`transaction()` を
    `TransactionClosedError`（メッセージ `A query started inside the transaction had not finished when the transaction
    function settled. Await every query started inside DBModel.transaction() before returning.`）で失敗させる。
    ROLLBACK は未完了の問い合わせが終わった後に送る。この失敗は再試行しない。本体が失敗して決着した場合も、未完了が
    あれば本体のエラーではなく同じ `TransactionClosedError` を投げ、本体のエラーは `cause` に持たせる（本体のエラーが
    deadlock・接続エラーでも再試行しない）。未完了が無ければ本体のエラーをそのまま投げ、再試行の判定も従来どおり。本体の中で await した問い合わせ
    （`Promise.all` で全部を待つ場合を含む）は変わらない。入れ子の `transaction()` は外の接続を使い、外の本体の決着で判定する。
    数える処理は v1 分岐と scp で同じ `createTransactionGuard`（`src/connection-errors.ts`）。
  - **決着後の問い合わせ**: 本体が決着（成功・失敗）した後に、そのトランザクションの接続を通る問い合わせは
    `TransactionClosedError`（TS。メッセージ `Query issued after the transaction function settled. Await every query
    started inside DBModel.transaction() before returning.`）にし、DB へは送らない。BEGIN・COMMIT・ROLLBACK は本体が見る
    接続とは別に、トランザクションが持つ接続へ直接送る（`withTransactionAsync` の `pinned` / `control`、v1 分岐は
    `DBModel.transaction` の `guarded`）。返す Promise はライブラリの側で先に no-op の catch を付けてあり、`await` を
    付け忘れても `unhandledRejection`（プロセスの停止）にならない。失敗は logger の `error` に 1 回出す
    （v1 分岐は `DBConfigOptions.logger`、scp は `defaultLogger`）。
  - **BEGIN の失敗**: BEGIN も try の中。失敗しても接続は破棄して返す。
  - **貸し出し中の接続の切断**: 貸し出し中の pg Client の `'error'` を受けてログに出し、返却時にその接続は破棄する。
    pool の idle の接続の `'error'` も受ける（`guardLeasedClient` / `guardIdlePoolErrors`、`src/connection-errors.ts`）。
  - **時間切れ**: `DBConfig.queryTimeout`（秒）を、接続の設定（scp は ms の `queryTimeout`）まで渡し、サーバ側の時間切れとして
    効かせる。pg は未指定・0 を 30 秒とし、pg の Pool の `statement_timeout`（v1 分岐・scp とも接続の起動時のパラメータ。
    1 文ごとの `SET`/`RESET` はしない。自前の `PoolFactory` は factory 側で渡す）。MySQL は未指定・0 で時間切れなし、
    明示の値だけ接続の取得時の `SET SESSION max_execution_time`。scp を直接使うときの既定は 0（なし）で、30 秒の既定は
    `DBModel` から pg へ渡す所（`dbmodel-runtime.ts`）だけにある。
  - **確保済みの接続で開く**: `DBModel.acquireConnection()` が書き込み用の接続（scp は writer の pool の接続、v1 分岐は
    handler の接続）を確保して返す。`release()` は 2 回呼んでも 1 回だけ、`release(error)` は接続を捨てる。
    `TransactionOptions.connection` に渡すと、`transaction()` は接続を取らずその接続で BEGIN し（scp は
    `withTransactionAsync` の `pool.acquire` の代わり）、COMMIT・ROLLBACK の後も解放しない（解放は確保した側）。本体の包み
    （`createTransactionGuard`）は渡された接続にも同じに効く。再試行: 接続エラーは本体でも COMMIT の段でも再試行せずに
    投げる（`isUnretriedConnectionError`、`src/connection-errors.ts`。v1 分岐・scp で共通）。直列化の失敗・deadlock は
    同じ接続で ROLLBACK の後に BEGIN をやり直す。外のトランザクションがあるときに渡された接続は、外と同じ接続なら合流、
    違えばエラー。scp の pin（`runWithPinnedAsyncConnection`）は実行コンテキストごとに持つので、別の runtime
    （別の `createDBBase`）の入れ子は互いの接続に合流しない。
  - **書込の送り直しをしない**: 接続エラーで autocommit の書込を送り直さない（そのまま投げる）。読み取りの再試行は
    残す。writer に回した読み取り（`withWriter` の中、writer-sticky の間）も、回した側の判断を `executeOnWriter` から
    ドライバまで渡して再試行する。
  - **生の SQL（`DBModel.execute`）の振り分けと再試行**: 読み取り用の接続（reader）へ送り、接続エラーで送り直すのは、
    確かに読み取りだけの文（`isReadOnlyStatement`、`src/scp/middleware.ts`）に限る。先頭の語が select・show・pragma・
    values・table で `RETURNING` を含まない物。`with`・`explain` で始まる物は insert・update・delete・merge の語を
    含まなければ読み取り（`EXPLAIN ANALYZE DELETE …` は文を実行するので書き込み）。それ以外（`INSERT/UPDATE/DELETE …
    RETURNING` を含む）は書き込みとして writer へ送り、送り直さない。「行を返すか」（`rawExecute` の結果の扱い）とは別の判定。

```ts
await DBModel.transaction(async () => {
  const author = await User.findOne([[User.email, 'a@x.com']]); // 前提の読み
  if (!author) throw new Error('author not found');              // 短絡 = throw → 全体 rollback
  const post = await Post.create({ author_id: author.id, title: 't' }, { returning: true });
  await Comment.create({ post_id: post.id, body: 'c' });         // 直前の書込の id に依存
});
```

---

## 7. 宣言 → SCP 制限 TS → 生成物

宣言エンドポイント（§2.2）は `` `emitBehaviorModule` (`src/scp/emit/emitter.ts`) `` で **SCP 制限 TS** へ
lowering される。emitter は **自分では何もコンパイルしない**: emit される全成果物は既存の集約点が生み、
emitter はそれを TypeScript として **RENDER するだけ**である。

| emit される物 | 由来 |
|---|---|
| read SQL + param 順 | `` `compileSelect` (`src/scp/makesql/compile-select.ts`) `` |
| WHERE テキスト（全体/断片） | `` `compileWhere` (`src/scp/makesql/compile.ts`) `` |
| 静的 IN リストの membership | `` `inListPredicate` (`src/scp/makesql/json-array.ts`) ``（PG `= ANY(?)`） |
| write SQL + param 順 | `` `compileWriteNode` (`src/scp/makesql/tx.ts`) `` |
| relation batch SQL + キー | `` `compileRelationOp` (`src/scp/relation.ts`) `` |
| 行型 | `` `deriveReadRow` (`src/scp/makesql/outtype.ts`) `` |
| 列 SQL 型 | `` `deriveModelColumns` (`src/scp/decorator-adapter.ts`) `` |
| 文の宣言 | `` `DirectLeaves` (`src/scp/emit/direct.ts`) `` |

生成された SCP 制限 TS は `bc generate --from` が読み、go / rust / py / php / ts の native モジュールへ
落ちる（部品の関数を呼ぶコードは bc が自動生成）。**制御構造は bc 準拠のネイティブ TS**（`?:` / `&&` / `.map`）で、
新語彙を足さない。lower 可能サブセット外の自由 SQL は **契約付き Raw SQL**（`QueryView` #98 の派生 CTE
= `WITH <alias> AS (<query>) SELECT … FROM <alias>` を含む・`src/scp/emit/endpoint.ts` の `QueryView`）。

---

## 8. 生成物と実行時の断片モデル（可搬 IR は emit しない）

**litedbmodel は可搬 IR ドキュメントを emit しない**（`src/scp/index.ts`: `no runtime IR, no programmatic
compile`）。「中間 IR の形」ではなく、次の2つが実体である:

1. **静的宣言エンドポイント**（read + 単文 write）は `emitBehaviorModule` が **方言 SQL を焼き込んだ SCP
   制限 TS** へ落とし、`bc generate` が native 化する。component-graph IR は bc が所有し、litedbmodel は
   SCP 制限 TS を生むだけ。方言は **TS 側で一度だけ**解決される（§10）。
2. **ランタイム write/tx 経路**（`DBModel.transaction` と batch）は bc catalog leaf
   `` `makeSQL` (`src/scp/makesql/makesql.ts`) `` を通る。`makeSQL(sql, params, skip?)` は **1つの** catalog
   component で、`sql` はチューニング済み方言テキスト（`?` プレースホルダ、v1 と byte 一致）、`params` は
   束ねる値または **ネストした `makeSQL`**（サブクエリ）、`skip?` は presence 条件。`= ANY` / `LATERAL` /
   `UNNEST` / cast / batch は **全て `sql` 内のテキスト**でモデル化しない（`makesql.ts`: `never modeled`）。

**動的 WHERE（SKIP）の断片語彙**（CLAUDE.md §2 準拠・`src/scp/runtime.ts`）:

- 断片は **SQL テキスト + params + SKIP フラグ**だけ（中間 IR 語彙を作らない）。1断片 =
  `` `DynamicWhereFrag` (`src/scp/runtime.ts`) `` = `{ skipped, sql, params }` の均質な struct で、
  `cond`→null のバリアント要素にしない（native-codegen エミッタが拒否する形）。
- optional 述語を宣言した read だけが `` `DynamicWherePlan` (`src/scp/runtime.ts`) `` を運ぶ。bounded
  述語は emit 時に静的 WHERE へ lower される（native-clean）。plan は frags / lead / tail / tailParams を持ち、
  部品（`` `continueWhere` (`src/scp/runtime.ts`) ``）が生存断片を連結する（文字列 scan はしない）。
- **`?`→`$N` はプレースホルダ変換であって最終 SQL 確定後**（PG のみ・左から機械変換1パス）。SKIP で形が
  変わるため生成段では確定できない。`` `toDollarPlaceholders` (`src/scp/dialect.ts`) `` が最終フラットテキストを
  一度だけ走査する（番号振り直し問題は設計から消滅）。どの `?` がプレースホルダかの判定は 1 つ（`` `replacePlaceholders`
  (`src/DBValues.ts`) ``。文字列・引用符付きの名前・コメント・ドル引用符の中の `?` は対象外）で、5 言語の一致を
  `conformance/vectors/placeholders.tsv` で確かめる。
- **IN リストの件数展開もランタイム/ドライバ側**: 非空配列は方言のサーバ側展開（PG `= ANY(?)`・MySQL
  `JSON_TABLE`・SQLite `json_each`）で **ONE param・静的テキスト**、**空配列は `1 = 0`**（param なし・v1 と一致。
  `src/scp/makesql/json-array.ts`）。

---

## 9. 実行経路 — コンパイル経路は1本

**コンパイル経路は1本**（CLAUDE.md §1）: デコレータ付きモデル + 宣言エンドポイント →
`emitBehaviorModule` → SCP 制限 TS → `bc generate --from` → go / rust / py / php / ts native。部品の関数を呼ぶコードは
bc が自動生成する。

`emitBehaviorModule` が出すソースの `@leaf` は 3 種類で、宣言は `` `DirectLeaves` (`src/scp/emit/direct.ts`) `` が書く。

| `@leaf` | 数 | 中身 |
|---|---|---|
| 文 | 文ごとに 1 つ | 値の引数と、行の型。言語ごとに、呼ぶ部品の関数・引数の並び・一覧の値の変え方・列を読む関数（§10.4） |
| 親のキーの取り出し | 型ごとに 1 つ | 重なりと NULL を除いた、最初に出た順のキー |
| 子の組み付け | 型ごとに 1 つ | 子を、キーの等しい全部の親の欄に入れる。1 件だけの側は、並びの最初の子（無ければ NULL） |

- 文の `@leaf` は、部品の関数を直接呼ぶコードになる。接続・middleware・行の受け取り・失敗の変換は部品が担い、関数の
  名前と引数は §10.3 に書く。
- 下の 2 つは、生成コードの中の繰り返しになる。部品は呼ばず、DB にも触れない。
- 文の行の数（0 か 1、必ず 1、一覧）と、型の違うキーの比べ方（§5）は、呼ぶ所ごとに違うので、
  `@behavior` の `nativeCalls` に書く。

列の値は、宣言の型ごとに 1 つの形で返す。driver の違いは部品が吸収し（§10.4・§10.5）、宣言と違う値は
`TYPE_MISMATCH` にする。

**真のアドホッククエリ**（形が実行時にしか決まらない `find({ where })`）は静的 SQL を持たないので **v1
命令パス**で走る（`src/scp/emit/endpoint.ts`）。SKIP は「動的だから v1」ではない — optional 述語は §8 の
断片モデルで codegen 経路に載る。

各言語の実行モデルは bc の native codegen が決める（go/rust は `go-typed-native` / `rust-typed-native`、
py/php は `python-native` / `php-native`。いずれも IR を持たない生成コードで、部品の関数を直接呼ぶ）。
同一の IR から同一のコンパイラが各言語の生成物を出すので、経路差による意味論のズレは構造上生じない。

---

## 10. 多言語 Runtime と Conformance

- 各言語 runtime = **litedbmodel SQL runtime**（driver + 実行コンテキスト + dialect + 生成コードが呼ぶ関数。§10.1〜§10.6）。go / rust は bc の
  値・plan primitives を共有し、python / php の runtime は bc に依存しない（生成モジュールが単体で完結する）。
- Conformance（bc の golden 方式）: 同一エンドポイント + 同一入力 → **同一 SQL テキスト + 同一 assembly 結果**。
- **分解**: 方言軸はコンパイル時に **TS 側で1回検証**（`src/scp/dialect.ts` の doc-comment: `方言軸は
  コンパイル時に TS 側で1回検証`。既存 SqlBuilder 資産 + golden SQL）。言語軸は「同一入力 → 同一 SQL +
  同一結果」の機械検証。→ conformance 行列が **「方言 3 × 言語 5」から「3 + 5」に分解**する。
- 実 DB conformance は dockerized PostgreSQL + MySQL（SQLite はインプロセス参照）で、5言語 runtime が同一
  ベクタを replay する。

### 10.1 責務 — 生成コード / 部品（runtime）/ bc の emitter

| 部品 | する事 | しない事 | 前提 | 保証 |
|---|---|---|---|---|
| 生成コード | 部品の関数を普通の引数で呼ぶ。行を進めながら欄の型を確かめ、宣言の型の完成形を作る。親と子を組み合わせる。失敗に段の名前を付ける | 接続を選ばない。middleware を見ない。driver の失敗の種類を判定しない | SQL・列の位置・方言・使う機能は生成の時に決まっている | 宣言した型の値だけを返す。違えば、段の名前の付いた失敗にする |
| 部品（各言語の runtime） | 接続を選ぶ。middleware を通す。placeholder を付ける。文を実行し、行を受け取り、閉じる。driver の値・失敗の違いを吸収する | 行を組み合わせない。SQL を組み立てない（optional の述語の連結を除く。§8）。渡された引数の型を確かめない | 引数は、同じ版の生成コードが渡す | 成功・失敗・途中の中断のどれでも、行・文・接続を残さない |
| bc の emitter | 部品を呼ぶ文と、行から完成形を作る文を出す | DB を知らない | 欄を読む関数は、宣言の型と方言から決まる | 5 言語で同じ順に実行し、同じ所で止まる。行を進めている間に別の文を実行しない |

### 10.2 同期・非同期と、1 本の接続の順番

| 言語 | 呼び方 | トランザクションの中の文の順番 | 行の渡し方 |
|---|---|---|---|
| TypeScript（PostgreSQL・MySQL） | 非同期（`Promise`） | driver が、出した順に 1 つずつ実行する。MySQL の `RETURNING` の代わりの処理は、終わるまで次の文を待たせる | 一覧 |
| TypeScript（SQLite） | 同期 | 1 つずつ | 一覧 |
| Go | 同期。goroutine で並行 | 1 つずつ。文は、行を閉じるまで接続を持つ。待つ間に `context` が終わると、その文だけが失敗する | `Query` は 1 行ずつ。`Execute` は一覧 |
| Python | 同期。thread で並行 | ロックで 1 つずつ。行を全部受け取ってからロックを放す | 一覧（組） |
| PHP | 同期 | 1 つずつ | 一覧（位置の配列） |
| Rust | 非同期（`async fn`。同期の `blocking` は、それを呼んで待つ） | ロックで 1 つずつ。待つ間は thread を止めない | 1 行ずつ（行を全部受け取り、接続を返した後に渡す） |

- トランザクションが終わった後に、そのトランザクションの文脈で文を実行すると、接続に送らずに失敗にする。
- Rust は、応答を待つ間に future が捨てられた接続・トランザクションの途中の接続・設定を戻し終わっていない接続を、pool へ返さずに閉じる。
  pool は tokio ごとに持つ（接続は、開いた tokio だけが応答を受け取れるため）。
- Go の `Query` の繰り返しの中で、同じトランザクションの別の文を実行すると、互いに待ち合う。行を集めてから
  実行するか、全部の行を受け取ってから返る `Execute` を使う。

### 10.3 文を実行する関数

どの言語も、SQL と値を普通の引数で受け、1 回の呼び出しで 1 つの文を実行する。

| する事 | TypeScript | Go | Python | PHP |
|---|---|---|---|---|
| 行の一覧 | `query(statement, params)` | `Query(ctx, opts, sql, cols, args...)` | `query(sql, params, columns, write, db)` | `query($sql, $params, $columns, $write, $db)` |
| 0 か 1 行 | `atMostOneRow(step, rows)` | `QueryRow`（引数は `Query` と同じ。無ければ `nil`） | `one_or_none(rows)` | `queryOptional`（引数は `query` と同じ。無ければ `null`） |
| 必ず 1 行 | `exactlyOneRow(step, rows)` | `QueryOne` | `exactly_one(rows)` | `queryOne` |
| 行を返さない書き込み | `run(statement, params)` | `Exec(ctx, opts, sql, args...)` | `execute(sql, params, db)` | `exec($sql, $params, $db)` |
| 列の並びが実行の時に決まる文 | `query`（行は列の名前で持つ） | `Options.ByName` | `query_named` | `queryNamed` |
| optional の述語（§8） | `queryWhere(statement, params, where)` | `Options.Where` | `dynamic_where` | `where` |
| 関連の子の行数の上限 | `` `assertRelationHardLimit` (`src/scp/limit-config.ts`) `` | `Options.Limit` | `check_limit` | `queryRelation` |

件数が宣言と違う時は、`OP_FAILED` の失敗にする。文は `expected at most 1 row, got more`・
`expected 1 row, got more`・`expected 1 row, got none (the row may have been written)` の 3 つ。

- **TypeScript** — `` `AsyncSqlRuntime` (`src/scp/runtime.ts`) ``（PostgreSQL・MySQL）と
  `` `SqlRuntime` (`src/scp/runtime.ts`) ``（SQLite）。`statement(sql, { write, db })` が placeholder の付いた文を
  1 回だけ用意し、`query`・`run` がそれを繰り返し使う。`limitConcurrency(limit)` は、同時に出す文の数を抑える。
  トランザクション・`withWriter`・middleware の範囲は、1 つの非同期の文脈にまとめて持つ
  （`` `ExecutionScope` (`src/scp/scope.ts`) ``）。
- **Go** — `` `Query` (`go/litedbmodel_runtime/query.go`) `` ほか。`ctx` は
  `` `BindLeafTransport` (`go/litedbmodel_runtime/leaf_transport.go`) `` が返す物で、取り消しと期限は文に届く。
  `Options` は、名前付きの接続（`DB`）・行を返す書き込み（`Write`）と、上の表の 3 つを持つ。`nil` は、既定の接続の
  読み取り。行（`` `Row` (`go/litedbmodel_runtime/row.go`) ``）は次の行で上書きされるので、欄はその場で読む。
- **Python** — `` `query` (`python/litedbmodel_runtime/rt.py`) `` ほか。接続は、`with_leaf_transport` が開いた範囲
  （`ContextVar`）から、文ごとに 1 回読む。driver の例外はそのまま投げ、生成コードが段の名前を付ける。
  書き込みは、SQL を用意する前に `` `check_write_allowed` (`python/litedbmodel_runtime/exec_context.py`) `` が判定する。
  トランザクションの中かどうかは範囲を作る時に決めてあり（`writable`）、中の書き込みは、その印を 1 回読むだけになる。
- **PHP** — `` `Rt` (`php/src/Rt.php`) `` の静的メソッド。接続は `Leaves::withTransport` が束ねた文脈から読む。
  一覧の引数は、生成コードが `Rt::jsonArray`・`Rt::pgArray` で 1 つの文字列にして渡す。driver の例外はそのまま投げ、
  生成コードが段の名前を付ける。
  書き込みは、SQL を用意する前に `` `checkWriteAllowed` (`php/src/ExecutionContext.php`) `` が判定する。
- **Rust** — `` `query` (`rust/litedbmodel_runtime/src/rt.rs`) `` ほか。`query_opt`（0 か 1 行）・`query_one`（必ず 1 行）・
  `run`（行を返さない書き込み）・`query_relation`（上限付きの関連）と、列を名前で探す `query_named` など。引数は
  `&dyn Param` の一覧で渡す。戻り値は 2 段で、外側が呼び出しの失敗（文・件数・上限）、内側が欄の型の違い。生成コードは、
  外側だけに段の名前を付ける。接続は `with_ambient_context` が束ねた文脈（tokio の `task_local`）から、文ごとに 1 回読む。
  開いているトランザクションは別に覚え、同じ接続の束の文脈なら、どの文脈で呼んでもそこに合流する。

### 10.4 欄を読む関数

欄は、宣言の型と方言で決まる 1 つの関数で読む。値が宣言の型なら、そのまま返す。driver が別の形で返す値（MySQL の
真偽の `1` など）は宣言の型に直し、直せない値は `TYPE_MISMATCH`、列が無い時は `MISSING_PROP`（NULL を許す列なら null）にする。NULL を許す列は、
`opt` の付いた関数で読む（Python は、引数 `expected` の `opt(…)` で分ける）。

| 宣言 | 方言 | TypeScript | Go | Python | PHP | Rust |
|---|---|---|---|---|---|---|
| `int` | PostgreSQL・SQLite | `intField` | `Int` | `to_int` | `int` | `int` |
| `int` | MySQL | `int64Field` | `Int` | `to_int` | `int` | `int` |
| `float` | PostgreSQL | `floatField` | `Float` | `to_float` | `pgFloat` | `float` |
| `float` | MySQL・SQLite | `floatField` | `Float` | `to_float` | `float` | `float` |
| `bool` | PostgreSQL | `boolField` | `Bool` | `to_bool` | `bool` | `bool` |
| `bool` | MySQL・SQLite | `intBoolField` | `BoolFromInt` | `to_flag` | `flag` | `bool_from_int` |
| `string` | 全部 | `stringField` | `Text` | `to_string` | `string` | `string` |
| `string`（小数・JSON の列） | SQLite | `numericTextField` | `NumberText` | `to_decimal` | `numeric` | `number_text` |
| 配列（要素の型ごと） | PostgreSQL | `stringListField` など | `TextList`・`IntList`・`FloatList`・`BoolList` | `to_string_list`・`to_int_list`・`to_float_list`・`to_bool_list` | `stringList`・`intList`・`floatList`・`boolList` | `string_list`・`int_list`・`float_list`・`bool_list` |

定義は `` `stringField` (`src/scp/fields.ts`) ``・`` `OptInt` (`go/litedbmodel_runtime/row.go`) ``・
`` `to_int` (`python/litedbmodel_runtime/rt.py`) ``・`` `Field` (`php/src/Field.php`) ``・
`` `Row` (`rust/litedbmodel_runtime/src/rt.rs`) ``。Python と PHP は、生成コードが型を
その場で確かめ、合わない時だけ関数を呼ぶ（配列は、NULL のほかは必ず呼ぶ）。MySQL の `BIGINT UNSIGNED` で 64 bit の整数に収まらない値は、
部品の PyMySQL の cursor が `` `_BeyondInt64` (`python/litedbmodel_runtime/driver.py`) `` にするので、`to_int` が失敗にする。
返す値の形は README の「Values in generated code」に書く。

Rust は、PostgreSQL と MySQL の値を 2 進の形で受け取り、文字列で返す値は server と同じ文字列に組み立てる
（`` `Zone` (`rust/litedbmodel_runtime/src/temporal.rs`) ``・`` `pg_text` (`rust/litedbmodel_runtime/src/livedb.rs`) ``）。`timestamptz` の offset は、server が知らせるセッションの
時間帯の名前から計算する。時間帯の一覧に無い名前の時は、同じ時刻を UTC の `+00` で返す（文字列は、ほかの言語と違う）。

### 10.5 driver の違いを吸収する場所

| 種類 | 場所 |
|---|---|
| driver に頼めば済む物（日時・小数・JSON を文字列で受ける、整数を 64 ビットで受ける、MySQL の `UPDATE` の件数を一致した行の数にする、SQLite の外部キーを有効にする） | 接続を作る時に 1 回 |
| 列の型で読み方が決まる物（Go の PostgreSQL。`` `pgReaders` (`go/litedbmodel_runtime/postgres.go`) ``） | 結果の列ごとに 1 回 |
| 宣言の型が無いと決まらない物（MySQL・SQLite の真偽、SQLite の小数） | 欄を読む関数（§10.4） |
| 引数（PHP の `false`、TypeScript の SQLite の真偽、Go の MySQL の引数の型ごとの準備） | 引数を渡す 1 か所 |
| 失敗の番号（SQLSTATE・errno・SQLite の code） | 失敗を分類する 1 か所（§10.6） |

TypeScript は、同じ接続を `DBModel` と生成コードが使い、JSON・interval・配列の要素の読み方だけが違う。生成コードの
読み取りは、文ごとに `'server-text'`（`` `RowDecoding` (`src/scp/exec-context.ts`) ``）を付け、server の文字列のまま受ける。

### 10.6 失敗の分類

driver の失敗は、DB の番号だけで `kind`（`constraint_violation` / `foreign_key_violation` / `retryable` /
`driver_error`）と `constraint`（`unique` / `foreign_key` / `not_null` / `check`）に分ける。文面では判定しない（文面には、
行や引数の値が入るため）。例外は PHP の SQLite で、PDO が制約の種類の番号を返さないため、値を含まない driver の文から
決める。トランザクションの再試行も同じ番号で決め、番号で決まらない失敗（接続の断など）だけを driver の文で判定する。

| 言語 | 取り出す関数 |
|---|---|
| TypeScript | `` `sqlFailureOf` (`src/scp/errors.ts`) `` |
| Go | `` `SqlFailureOf` (`go/litedbmodel_runtime/errors.go`) `` |
| Python | `` `sql_failure_of` (`python/litedbmodel_runtime/errors.py`) `` |
| PHP | `SqlFailure::of`（`php/src/SqlFailure.php`） |
| Rust | `` `sql_failure_of` (`rust/litedbmodel_runtime/src/errors.rs`) `` |

Rust では、生成コードの失敗から `source()` で `SqlFailure`、その先で driver の失敗に届く。再試行の判定も、失敗の連なりの全部を見る。

---

## 11. Consumer 実装点（litedbmodel が書くもの / bc から得るもの）

**litedbmodel v2 が実装する（`src/scp/index.ts` の4点の具体化）:**

1. **Leaf**: codegen 経路は、文ごとの `@leaf` の宣言（`` `DirectLeaves` (`src/scp/emit/direct.ts`) ``）。ランタイム経路は
   `` `makeSQL` (`src/scp/makesql/makesql.ts`) ``（1 component の catalog leaf）。
2. **Handler**: catalog leaf の唯一の consumer 実装点（`` `renderPlaceholders` を含む
   `src/scp/makesql/handler.ts` ``）— bind params → SQL 実行 → 行→論理モデル assembly。副作用/driver/接続は
   ここに閉じる（IR は実装を運ばない）。
3. **Backend Compile**: 宣言エンドポイント → 方言 SQL + param 順（`src/scp/makesql` の `compile-*`）。
4. **Error Mapping**: driver エラー → SCP Failure。`` `SqlFailure` (`src/scp/errors.ts`) `` は安定した `kind`
   （`constraint_violation` / `foreign_key_violation` / `retryable` / `driver_error`）と bc の `PolicyKind`
   （fail / retry / continue）を運ぶ。未知コードは loud（silent catch-all にしない）。3 つの DB の番号から同じ `kind` と
   制約の種類を決める（§10.6）。
5. **各言語ランタイム**: 実行コンテキスト・接続ルーティング・driver の違いの吸収（§10）。`DBModel` の API（TS）では、
   関連の組み分け・列の値の変換・typed-object も持つ。
   TS の MySQL の pool は、v1 driver・SCP の runtime とも `` `mysqlConnectionOptions` (`src/scp/makesql/pool-executor.ts`) ``
   が組み立てる接続先と `DBConfig.mysql2`（TLS・公開鍵。既定は mysql2 のまま）で開く。

**bc から得る（実装しない）:** component-graph IR 構造・Expression 評価・Execution Plan 実行・
`runBehavior` / `validateEnvelope`・codegen 基盤・conformance runner。

---

## 12. TS 公開 API の v1 → v2 移行（破壊的）

| 面 | v1 | v2 |
|---|---|---|
| CRUD + condition タプル + SKIP | Active Record | ほぼ不変（内部が codegen/命令 経路に分かれる） |
| `await post.author`（lazy） | prototype getter（Promise） | 残す（getter → 事前コンパイル relation op 起動・§5） |
| 結果オブジェクト | DBModel インスタンス | **typed-object**（own props はデータのみ・§4） |
| インスタンスメソッド | クラスメソッド | typed-object には無い → `hydrate: (raw)=>new Domain(raw)` で回復 |
| 完全動的 Raw SQL | `execute`/`query` | 契約付き Raw SQL（`QueryView` / v1 命令パス） |
| 書込列順 | 挿入順（v1.x で保全） | **canonical アルファベット順**（v2 write 経路の SSoT・§6） |

破壊の中心は「結果がインスタンス → typed-object」。メソッドは `hydrate` で回復。v1.x はメンテブランチ
`v1.x` で保全する。

---

## 13. DB 挙動差 — SQL テキストを超える差の closeable-by-convention 線

SQL テキストが一致しても DB 挙動が一致するとは限らない（NULL 順序・照合・timezone・浮動小数）。これらは
**「方言コンパイル時規約」で閉じられる線の内側だけ**を仕様が保証する（`src/scp/dialect.ts` の doc-comment:
`spec §13 closeable-by-convention line`）。

- **機械的に閉じる規約は NULL 順序の決定性1つ**: `` `orderByNulls` (`src/scp/dialect.ts`) `` が
  `ORDER BY … NULLS FIRST/LAST` 要件を方言別にレンダーする。PostgreSQL / SQLite(3.30+) は native
  `NULLS FIRST/LAST`、MySQL は先頭に `<expr> IS NULL` ソートキーを足して等価に emulate する。
- **照合（collation）・timezone・浮動小数の意味は明示的にスコープ外**（silent に既定へ潰さず、規約の外だと
  ドキュメントする）。
- **`timestamptz` の値は、セッションの時間帯の offset が付いた server の文字列**（5 言語の
  生成コード）。値は同じ時刻を指すが、文字列はセッションの時間帯で変わる。DBModel API（TypeScript）は、日時の値の型を
  列から取り、セッションの時間帯によらず同じ時刻を読み書きする（`` `pgUnnestArray` (`src/drivers/pg-array-param.ts`) ``）。
  次の経路は時間帯の影響を受ける。
  - offset の無い文字列を渡すと、セッションの時間帯の日時として読まれる。
  - `QUERY`（view）の endpoint の、日時を含む複合キーの IN は、`timestamp` として変換する。

  これらの経路で `timestamptz` を扱う場合は、セッションの時間帯を UTC にする（`UTC` では全ての経路が同じ時刻になる）。
- **値の形で残る違い**は README の「Values in generated code」に書く（MySQL の FLOAT、MySQL の式の中の整数値の小数）。
- プレースホルダ・INSERT conflict 節・guard INSERT など、SQL テキストの方言差はすべて `Dialect` 戦略
  （`src/scp/dialect.ts` の凍結レコード `SQLITE` / `POSTGRES` / `MYSQL`）に閉じ、エンジンコードに散在する
  `?:` を置かない。

---

## 14. バージョニング / エコシステム位置づけ

- **v2.0 系（破壊的）**。v1.x はメンテブランチ `v1.x` で保全（別トラック・v1 の SQL は byte 保全）。
- litedbmodel v2 = behavior-contracts の **SQL バックエンド consumer**（graphddb=DynamoDB と対）。IR /
  Expression / runtime-core / codegen / conformance を共有し、Backend Compile + Handler + Catalog leaf +
  Error Mapping のみを供給する。
- リリースは **5レジストリ**（npm / crates.io / PyPI / Go-tag / Packagist）。
