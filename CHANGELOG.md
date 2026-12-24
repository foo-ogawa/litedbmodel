# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/).

## [2.4.0] - 2026-12-24

**生成コードの戻り値の形（全部の言語）と、値の形・失敗の種類を変えた。Rust のランタイムは非同期になった。更新の前に「Changed」を確認する。
「生成し直した後」と書いた項目は、behavior-contracts 0.14.0 で `bc generate` を実行し直した後に変わる。ほかは更新だけで変わる。**

### Changed

#### 戻り値の形（生成し直した後。全部の言語、#455）

宣言から件数が決まる操作は、配列でなく 1 件を返す。呼び出し側の `[0]` を外す。`DBModel` の `find` などの API は変わらない。

| 宣言 | 前 | 新 |
|---|---|---|
| 行を返さない作成・更新・削除 | 要約 1 件の配列 | 要約 |
| `create` で `returning` がある（`onConflictAction: 'ignore'` でない） | 1 件の配列 | 行 |
| `create` で `returning` があり、`onConflictAction: 'ignore'` | 0 か 1 件の配列 | 行か null |
| `read` で `limit: 1` | 0 か 1 件の配列 | 行か null |
| `read` と、`returning` のある `update`・`delete` で、主キーの全部の列に、省けない「＝」の条件がある（view を除く） | 0 か 1 件の配列 | 行か null |
| そのほか（`createMany`・`updateMany` の `returning`、`limit: { param }`、省ける条件など） | 配列 | 配列（変わらない） |

```ts
const user = (await repo.findById({ id }))[0];  // 前
const user = await repo.findById({ id });       // 新（行か null）
```

- 件数が宣言と違う時は、`OP_FAILED` の失敗になる。
- PostgreSQL の trigger が行の追加を取りやめた時、`returning` のある `create` は、空の配列でなく失敗になる。
  件数だけが要る場合は `returning` を外す。
- 親が 0 件の時（親のキーが全て NULL の時を含む）は、関連の SQL を実行しない。結果は同じで、middleware に届く文の数が減る。
- 型の違う値を読んだら、残りの SQL を実行せずに失敗する。前は、全部の SQL を実行した後に失敗していた。

#### 生成の手順（#455）

**前の版で生成したコードは 2.4.0 では動かない。必ず生成し直す。**

生成したコードが、ランタイムの関数を直接呼ぶ形になった。behavior-contracts 0.14.0 で、次のとおりに直してから生成し直す。

宣言を TypeScript に変換する所から、`leafImport` を外す。渡したままだと、
`emit: 'leafImport' is no longer used: the generated module calls the runtime directly. Remove it from the spec.` で失敗する。

```ts
emitBehaviorModule({ behavior: 'Repo', dialect: 'postgres', leafImport: '…/leaf-transport.js', endpoints });  // 前
emitBehaviorModule({ behavior: 'Repo', dialect: 'postgres', endpoints });                                      // 新
```

`bc generate` の引数から、`--leaf-transport` と `--leaf-transport-import` を外す。TypeScript は `--lang` も変わる。

```bash
bc generate --from repo.ts --behavior Repo --out repo.gen.ts --lang typescript-native                                                 # 前
bc generate --from repo.ts --behavior Repo --out repo.gen.ts --lang typescript-typed --runtime-import behavior-contracts/runtime      # 新
```

TypeScript は、生成したモジュールの結び方も変わる。Go・Python・PHP の結び方と呼び方は変わらない。Rust は、関数が `async fn` になる（下の「Rust のランタイムを非同期にした」）。
PHP は、生成した関数の引数に宣言の型が付く（`posts(int $authorId)`）。型の違う値は、呼ぶ側のファイルが `strict_types=1` なら
`TypeError` になる（`posts("1")` など。`strict_types` でなければ PHP が変換する）。`null` は、NULL を渡せる引数でなければ、常に `TypeError` になる。

```ts
const repo = bindTypedAsync(leafHandlersAsync({ execAsync: ctx, dialect: 'postgres' }));  // 前
const repo = bindAsync(new AsyncSqlRuntime({ execAsync: ctx, dialect: 'postgres' }));     // 新

const repo = bindTyped(leafHandlers({ exec: ctx, dialect: 'sqlite' }));                   // 前（SQLite）
const repo = bind(new SqlRuntime({ exec: ctx, dialect: 'sqlite' }));                      // 新（SQLite）
```

TypeScript・Go・Rust・Python は、生成したモジュールから次の名前も無くなる。自分のコードから使っている場合だけ、書き換える。

| 言語 | 無くなる名前 | 代わりの書き方 |
|---|---|---|
| TypeScript | `bindTyped`・`bindTypedAsync` と、その型（`BindTyped`・`BindTypedAsync`） | `bind`・`bindAsync`（上の例） |
| TypeScript | `bindJsonAsync` | `bc generate` に `--ts-api async,bindJson` を付けて生成し、`bindJsonAsync(new AsyncSqlRuntime(…))` を呼ぶ |
| TypeScript | `bindJson` | `--ts-api sync,bindJson` を付けて生成し、`bindJson(new SqlRuntime(…))` を呼ぶ |
| TypeScript | `marshalOutput_*`・`marshal<型の名前>` | なし。`bind`・`bindAsync` の戻り値に、宣言の型が付いている |
| TypeScript・Go・Rust・Python | `COMPONENT_NAMES`・`EXPECTED_SPEC_VERSIONS`（TypeScript）、`ComponentNamesNativeRaw`・`ExpectedSpecVersions`（Go）、`COMPONENT_NAMES_NATIVE_RAW`（Rust）、`COMPONENT_NAMES_NATIVE`・`EXPECTED_SPEC_VERSIONS`（Python） | なし |
| TypeScript・Go・Rust | SQL を実行する関数の引数の型（`ExecOptions`・`WriteMode`・`CapGuard`・`DynamicWherePlan`・`DynamicWhereFrag`） | なし |

- `bind`・`bindAsync` も一緒に使う場合は、`--ts-api` に `bind` を足す（`async,bind,bindJson`）。同期と非同期の両方が要る場合は、`sync,async,bind,bindJson`。
- **TypeScript の `bind`・`bindAsync` は、引数の型を全ては確かめない。** 外から受け取った JSON の整数は、`bindJson`・`bindJsonAsync` に渡す。`bigint` に変換し、
  整数でない値（`1.5`・`"5"`）と ±(2^53−1) を超える数は、SQL を送る前に失敗する。`bind`・`bindAsync` に渡す場合は、`Number.isSafeInteger(n)` を確かめてから `BigInt(n)` で渡す。

生成したコードだけが使っていた、前の口を削除した。自分のコードから呼んでいる所は、新しい口に直す。

| 言語 | 削除した口 | 新しい口 |
|---|---|---|
| TypeScript（`litedbmodel/scp`） | `Db`・`LEAF_TRANSPORT_SYMBOLS`・`leafHandlers`・`leafHandlersAsync`・`LeafContext`・`AsyncLeafContext`・`executeSQL`・`executeSQLAsync`・`prepareSql`・`assembleDynamicWhere` | `SqlRuntime`・`AsyncSqlRuntime` |
| TypeScript（`litedbmodel/scp`） | `relationKeyTypeResolver`・型 `KeyTypeResolver` | なし。どこからも使っていなかった |
| Go | `ExecuteSQL` | `Query`・`QueryRow`・`QueryOne`・`Exec` |
| Python | `execute_sql`、`leaves` の `resolve_pg_array_cast`・`infer_pg_array_type`・`PG_ARRAY_CAST_TOKEN` | `rt` の `query`・`execute` |
| PHP | `Leaves::executeSQL`、`StaticBundle::resolvePgArrayCast` | `Rt::query`・`Rt::exec` |
| Rust | `execute_sql` | `rt` の `query`・`query_opt`・`query_one`・`run` |
| TypeScript・Go・Python・PHP | 関連の組み分け: `pluck`・`group`（TypeScript）、`PluckKeys`・`GroupChildren`（Go）、`pluck_keys`・`group_children` と `grouping`（Python）、`Leaves::pluckKeys`・`Leaves::groupChildren` と `Grouping`（PHP） | なし。生成したコードの中で組み分ける |
| Rust | 関連の組み分け: `pluck_keys`・`group_children`、`grouping` のモジュール（`group_by_key`・`attach_to_parent`・`dedupe_key_tuples`・`key_identity`・`resolve_key_indices`・`count_parent_keys`・`KeyCell`・`KeyIdentity`） | なし。生成したコードの中で組み分ける |
| Rust | `leaves` と `value_codec` のモジュール（`value_codec` の `compact_value`・`array_param_json`）、`sql_render` の `resolve_pg_array_cast` | なし |
| Rust | `litedbmodel_runtime` の直下の `probe_string_at`・`probe_int_at`・`probe_float_at`・`probe_bool_at`・`probe_row_at`・`probe_list_at`・`Probe` | なし。生成したコードは `rt` の `Row` から値を読む |

手で書いた SQL を流す口（`rawExecute` など）は変わらない。

#### 値の形（#455）

新しい値の一覧は README の「Values in generated code」。日時・小数・JSON は、DB が返す文字列のままになる。
文字列を自分で加工・比較している所を、新しい値に合わせる。

TypeScript（生成コード。`DBModel` の値は変わらない）:

| DB・列の型 | 前 | 新 |
|---|---|---|
| PostgreSQL JSON・JSONB、MySQL JSON のオブジェクト・配列 | 失敗 | `{"a": 1}`（文字列） |
| 同じ列の JSON の `null`・`"s"` | `null`（NULL）・`s` | `"null"`・`"\"s\""`（JSON の文字列） |
| PostgreSQL INTERVAL | 失敗 | `1 day 02:00:00` |
| PostgreSQL BIGINT・NUMERIC・日時・JSONB の配列 | 失敗 | 要素の型の一覧 |
| SQLite に渡す真偽の引数 | 失敗 | `1`・`0` として渡す |

Go:

| DB・列の型 | 前 | 新 |
|---|---|---|
| PostgreSQL REAL の 1.1 | `1.100000023841858` | `1.1` |
| PostgreSQL TIMESTAMPTZ | `2026-06-01 04:30:00.5`（UTC） | `2026-06-01 04:30:00.5+00`、東京のセッションでは `2026-06-01 13:30:00.5+09` |
| PostgreSQL の紀元前の日時 | `-0043-03-15` | `0044-03-15 BC` |
| MySQL FLOAT | 失敗 | `1.1` |
| MySQL BIGINT UNSIGNED（接続の設定を使う場合と、トランザクションの中の、引数の無い文） | 失敗 | `5` |
| MySQL DECIMAL への書き込み（同じ SQL に、小数、長い 10 進の文字列の順に渡した時） | `12345678901234567000.0000000000` | `12345678901234567890.1234567890` |

- TIMESTAMPTZ を UTC の日時として解析していた所は、offset を読む形に直す。
- 前の版で丸まった DECIMAL の値は、元の値で書き直す。

Python:

| DB・列の型 | 前 | 新 |
|---|---|---|
| PostgreSQL NUMERIC・MySQL DECIMAL で、値が整数の物（500.00） | 失敗 | `500.00` |
| 整数として宣言した `SUM`（PostgreSQL BIGINT・MySQL INT） | `10` | 失敗。文字列として宣言すると `10` |
| PostgreSQL JSON・JSONB | `{'a': 1}`、`null` は NULL、`"s"` は `s` | `{"a": 1}`、`null`、`"s"`（JSON の文字列） |
| PostgreSQL TIMESTAMP・TIME の小数の秒 | `.500000` | `.5` |
| PostgreSQL TIMESTAMPTZ・TIMETZ | `+00:00`・`+09:00` | `+00`・`+09` |
| PostgreSQL INTERVAL | `30 days, 0:00:00`、`1 day, 2:00:00` | `1 mon`、`1 day 02:00:00` |
| PostgreSQL の `infinity`・紀元前・10000 年以降・`24:00:00` | 失敗 | DB の文字列 |
| PostgreSQL の配列 | 失敗 | 要素の型の一覧 |
| MySQL DATETIME(6) で小数の秒が 0、DATETIME(3) | 小数の秒なし、`.500000` | `.000000`、`.500` |
| MySQL TIME | `8:05:00`、`-1 day, 23:00:00`、`4 days, 4:05:00` | `08:05:00`、`-01:00:00`、`100:05:00` |
| PostgreSQL REAL の列を 1.1 で検索 | 0 行 | 一致する行 |

- `SUM` は、文字列として宣言するか、SQL で整数に変換する（PostgreSQL `SUM(x)::bigint`、MySQL `CAST(SUM(x) AS SIGNED)`）。
- PostgreSQL に渡す小数の引数は、型が決まらない式（`SELECT ?` など）では文字列になる。`?::float8` と書く。

PHP:

| DB・列の型 | 前 | 新 |
|---|---|---|
| `false` を真偽の列に書く（PostgreSQL・MySQL） | 失敗 | `false` |
| `false` を書く（SQLite） | `''` | `0` |
| `false` を文字列の列に書く（MySQL・SQLite） | `''` | `'0'` |
| `false` を文字列の列と比べる（MySQL） | `''` の行と一致 | `'0'` の行と一致 |

- SQLite の真偽・整数の列に `''` が残っている場合は、次の SQL で直す: `UPDATE t SET b = 0 WHERE b = ''`

Rust:

| DB・列の型 | 前 | 新 |
|---|---|---|
| PostgreSQL TIMESTAMPTZ | `2026-06-01 04:30:00.5`（UTC） | `2026-06-01 04:30:00.5+00`、東京のセッションでは `2026-06-01 13:30:00.5+09` |
| PostgreSQL REAL・MySQL FLOAT の 1.1 | `1.100000023841858` | `1.1` |
| MySQL DATETIME(6) で小数の秒が 0、`.5` | 小数の秒なし、`.5` | `.000000`、`.500000` |
| PostgreSQL NUMERIC・MONEY・JSON・JSONB・TIME・INTERVAL・ENUM・配列、`infinity`・紀元前の日時 | 失敗 | DB の文字列、要素の型の一覧 |
| MySQL JSON・TIME | 失敗 | DB の文字列 |
| 自身で書いた SQL で読む MySQL BIGINT UNSIGNED の 2^63 以上 | 失敗 | `18446744073709551615`（文字列） |
| MySQL DECIMAL への書き込み（同じ SQL に、小数、長い 10 進の文字列の順に渡した時） | `12345678901234567000.0000000000` | `12345678901234567890.1234567890` |
| offset の無い文字列を TIMESTAMPTZ に渡す | UTC の日時として渡す | セッションの時間帯の日時として渡す |

- TIMESTAMPTZ を UTC の日時として解析していた所は、offset を読む形に直す。
- offset の無い文字列を TIMESTAMPTZ に渡している場合は、セッションの時間帯が UTC かを確認する。UTC でなければ、`+00` を付けて渡す。
- MySQL の接続の時間帯と `sql_mode` は、server の既定のままになる（前は、時間帯を UTC に、`||` を文字列の連結にしていた）。TIMESTAMP の列の値と
  `NOW()` は、server の時間帯の日時になる。自身で書いた SQL の `||` は、`CONCAT` に直す。

生成し直した後に、全部の言語で変わる値:

| DB・列の型 | 前 | 新 |
|---|---|---|
| MySQL・SQLite の真偽 | 失敗 | `true`・`false`（0 のほかは `true`） |
| SQLite の DECIMAL・NUMERIC、数だけの JSON | 失敗 | `500`・`12.5`（保存されている数の文字列。500.00 は `500`） |
| PostgreSQL の配列（Go・PHP） | 失敗 | 要素の型の一覧 |

部品が開いた MySQL の接続では、`UPDATE` の件数（`changes`）は、Go・Python・PHP でも、値が変わったかによらず、条件に一致した行の数になる
（値が変わらない行だけの時、`0` → `1`）。TypeScript・Rust と同じ数え方で、`0` は「一致する行が無い」と読める。

TypeScript・Python・PHP では、`with` で関連を読んだ行を JSON に変換すると、関連の欄が最後に並ぶ（生成し直した後）。前は、列も関連も名前の順だった。値は同じ。

#### Rust のランタイムを非同期にした（#455）

生成コードの関数は `async fn` になる（生成し直した後）。同期のコードからは `blocking` の関数で呼ぶ。使い方は `rust/README.md` に書いた。

```rust
let users = with_ambient_context(&ctx, || findUsers())?;         // 前
let users = with_ambient_context(&ctx, findUsers()).await?;      // 新
let users = blocking::run(&ctx, findUsers())?;                   // 新（同期のコードから）
```

更新だけで、コンパイルできなくなる所がある。次の表に合わせて直す。

| 前 | 新 |
|---|---|
| `for_driver(&driver)`・`for_routing(&routing)` | `for_driver(Arc::new(driver))`・`for_routing(routing)`（`Arc<RoutingConfig>`） |
| `ExecutionContext<'a, 't>` | `ExecutionContext`（値。複製して thread・task に渡せる） |
| `with_ambient_transaction`・`with_transaction`・`with_transaction_decided`・`with_transaction_decided_isolated`・`transaction_on`・`transaction_decided_on` | `transaction`・`transaction_decided`（名前付きの DB は `ctx.with_connection_name(…)`） |
| `transaction(&ctx, dialect, &options, \|tx\| …)` | 本体が future を返す。同期のコードからは `blocking::transaction` |
| `seam_execute`・`seam_run`・`raw_execute`・`raw_query`・`exec_ddl`・`build_routing_config`・`MysqlDriver::connect` | 同じ引数で `async` |
| `ExecutionContext` の `new`・`middleware`・`tx_driver`・`with_tx_connection`、`DriverConnection`・`TxConnectionRef`・`TxSlot` | 無し。文脈は `for_driver`・`for_routing` で作り、トランザクションの中の文脈は `transaction` が渡す |
| `run_guarded` | 無し。書き込みの確認は、生成コードの関数が行う |
| 失敗を作る関数 `write_outside_transaction`・`write_in_read_only` | `check_write_allowed`。失敗の `kind`（`write_outside_transaction`・`write_in_read_only_context`）は変わらない |
| `trait SqlHook` の `fn wrap(…, next: &SqlNext)` | `async fn wrap(…, next: Next<'_>)`。中で `next.run(sql, params).await` を呼ぶ |
| `SqlHookFn`・`Middleware`・`MiddlewareChain`・`MiddlewareDescriptor`・`register_middleware` | `SqlHook` を実装した型を、`create_middleware`・`use_middleware` に渡す |
| `active_sql_hooks`・`active_sql_empty`・`wrap_ambient`・`SeamNext`・`StateAny` | 無し。登録した middleware は、部品が自分で呼ぶ |
| `with_middleware_scope(\|\| …)` | `with_middleware_scope(async { … }).await` |
| `trait Driver` の `prepare`・`begin_tx`・`begin_tx_isolated`・`acquire_tx`・`session_connection` | `dialect` と `acquire` の 2 つ |
| `PreparedStatement`・`TxConnection`・`SessionConnection` | `trait Connection` の `execute`・`run`・`discard` |
| `RoutingHandle`・`BuiltPool`、`pg_pool_factory()`・`mysql_pool_factory()` | `Arc<RoutingConfig>`、`pg_pool_factory`・`mysql_pool_factory`（関数そのもの）。自作の `PoolFactory` は future を返す |
| `RuntimeError`・`re_error_to_sql_failure`・`map_sqlite_error`・`extract_code_from_message` | `SqlFailure`・`sql_failure_of` |

- tokio が、SQLite だけを使う場合にも必要になる（機能は `rt` と `sync` だけ）。`livedb` を付けた時の依存から、chrono・rust_decimal・
  deadpool-postgres が無くなり、jiff が増えた。
- 接続の上限（`max_pool`。既定は、接続の文字列から作ると 16、`ConnectionConfig` から作ると 10）は、tokio の runtime ごとになる。
  actix-web のように worker の数だけ runtime を作る場合は、
  「DB に許す本数 ÷ runtime の数」を `max_pool` にする。runtime が 1 つのアプリ（axum など）では変わらない。
- COMMIT の後の読み取りを書き込み用の DB に送る範囲が、thread ごとから、`for_routing` が返す文脈ごとになる。`for_routing` は、
  アプリで 1 回でなく、要求ごとに呼ぶ。
- future を途中で捨てる（timeout、要求の切断）と、その接続を閉じ、開いているトランザクションを取り消す。単独の書き込みと COMMIT の途中で
  捨てた時は、書けたかどうかが決まらない。
- トランザクションの本体の失敗に、`BehaviorError`・`anyhow::Error`・自身の型を使える（`TxError`）。生成コードの失敗でも、
  やり直しが効く。`source()` で元の失敗に届かない型では、やり直さない。

#### 失敗の種類（全部の言語、#455）

| DB の失敗 | 前の `kind` | 新しい `kind` と `constraint` |
|---|---|---|
| 一意制約・主キー（PostgreSQL・MySQL） | `driver_error` | `constraint_violation`・`unique` |
| NOT NULL（同） | `driver_error` | `constraint_violation`・`not_null` |
| CHECK（同） | `driver_error` | `constraint_violation`・`check` |
| 外部キー（同） | `driver_error` | `foreign_key_violation`・`foreign_key` |
| デッドロック・直列化の失敗・MySQL のロック待ちの時間切れ | `driver_error` | `retryable` |

- `driver_error` で分けていた所に、新しい種類を足す。文面で判定していた所は `constraint` に替える（README の「Database Failures」）。
- 失敗の文の先頭に付いていた `non-SQLite driver error:` を外した。PostgreSQL・MySQL の失敗では、driver の文がそのまま届く（Rust は、SQLite の番号の分からない失敗だけに付いていた）。
  Python は、先頭の `[23505]` などの番号も付かない。`[SQLITE_…]` は変わらない。文で判定している場合は、`kind`・`constraint` に替える。
- Rust: 64 bit の整数に収まらない MySQL の `BIGINT UNSIGNED` の値を読んだ時の失敗の `code` が、`OP_FAILED` から `TYPE_MISMATCH` に変わる（生成し直した後）。
- Rust: PostgreSQL・MySQL の列の型が宣言と違う時の失敗の `code` が、`OP_FAILED` から `TYPE_MISMATCH` に変わる（生成し直した後）。`OP_FAILED` で分けている所に、`TYPE_MISMATCH` を足す。
- Python: UTF-8 でない `bytea`・`VARBINARY` の値を文字列として読んだ時の失敗の `code` が、`OP_FAILED` から `TYPE_MISMATCH` に変わる（生成し直した後）。直し方は同じ。
- Rust: PostgreSQL の失敗の文に、DB の文と SQLSTATE が入る（前: `… : db error`、新: `… : ERROR: relation "users" does not exist (SQLSTATE 42P01)`）。
- Rust: 失敗の `source()` をたどると、driver の元の失敗に届く。PostgreSQL では、その文に DB が返す行の値（DETAIL）が入る事がある。`{:#}`・`{:?}` のように全部をたどる書き方でなく、失敗の文と `kind`・`constraint` をログに出す。
- TypeScript: 関連の子の値が宣言の型と違う時、失敗の文と `detail` が示す位置が、親からの道でなく、読んだ子の一覧の番号になる（生成し直した後）。
  型の違う子が複数ある時は、文に出る子が変わる場合がある。失敗する事と `code` は変わらない。
- Python・PHP・Rust: 接続の文脈の外で生成したコードを呼んだ時の失敗の文が変わる。Python・PHP は `scp leaf: a statement ran with no bound execution context` で始まり、削除した関数の名前（`execute_sql` など）が入らない。
- トランザクションの再試行も DB の番号で判定する。Go・Python・PHP で、やり直しても成功しない失敗までやり直す場合があった。
- TypeScript: mysql2 の例外の `sql` に、値の入った SQL でなく、placeholder のままの SQL が入る。`DBModel` が列の値を変換できない時の
  エラーの文は、値でなく列の名前を示す。

#### 書き込みは、トランザクションの中だけで動く（#455）

TypeScript:

- 生成したコードの書き込みは、その文が動く文脈でトランザクションが開いている時だけ動く。開いていない時は、何も送らずに `WriteOutsideTransactionError` になる。
  今までは、トランザクションの外でも書き込めた。TypeScript では、次のように囲む。

  ```typescript
  await transaction(ctx, () => repo.createUser({ name: 'John' }), {}, 'postgres'); // PostgreSQL・MySQL
  db.transaction(() => repo.createUser({ name: 'John' }))();                      // better-sqlite3
  ```

  - `DBModel` と生成したコードは、別の接続を使う。`DBModel.transaction` の中で生成したコードの書き込みを呼ぶと、エラーになる（逆も同じ）。1 つのトランザクションにまとめる書き込みは、どちらかにそろえる。
  - 自分で書いた SQL（`execute`・`rawExecuteAsync` など）は、今までどおり判定しない。
  - 自分で `ExecutionContext`・`AsyncExecutionContext` を実装している場合は、`inTransaction()` を足す。無い時は、トランザクションが無いものとして扱う。
- `litedbmodel/scp` の `runInTransactionScope` と `isInTransaction` を削除した。`checkWriteAllowed` は、1 つ目の引数に文脈を取る。
- `sqlFailureOf` は、送らなかった書き込みも `write_outside_transaction`・`write_in_read_only_context` として返す（`code` は空）。

Python・PHP: 生成したコードの書き込み（作成・更新・削除）は、トランザクションの外ではエラーになる。SQL は DB に送らない。
トランザクションは、書き込みと同じ接続（`ExecutionContext`）で開いた物だけを数える。外で書いている所は、`transaction()` で囲む。

```python
# Python
with_leaf_transport(ctx, "postgres", lambda: repo.create_user(email="a@b.c"))  # 前
with_leaf_transport(ctx, "postgres", lambda: transaction(ctx, lambda: repo.create_user(email="a@b.c"), None, "postgres"))  # 新
```

```php
// PHP（接続の設定〔setConfig〕を使う場合は routedTransaction()）
Leaves::withTransport($ctx, 'postgres', fn () => $repo::createUser('a@b.c'));  // 前
Leaves::withTransport($ctx, 'postgres', fn () => transaction($ctx, fn () => $repo::createUser('a@b.c'), null, 'postgres'));  // 新
```

- エラーは、`BehaviorError` の元の例外（Python は `__cause__`、PHP は `getPrevious()`）の `WriteOutsideTransactionError`。
  `with_writer()`・`withWriter()` の中の書き込みは、`WriteInReadOnlyContextError` になる（トランザクションの中でも）。
  `sql_failure_of`・`SqlFailure::of` の `kind` は、`write_outside_transaction`・`write_in_read_only_context`。
- 自分で始めたトランザクションの中の書き込みは動く。確定と取り消しも自分でする。
  - Python の `sqlite3`: 先に `conn.execute("BEGIN")` を実行する。`with conn:` だけでは始まっていないので、エラーになる。
    Python 3.12 以上の `autocommit=False` の接続では、そのまま動く。
  - PHP: `$pdo->beginTransaction()` を使う。PHP 8.3 以前の SQLite では、`$pdo->exec('BEGIN')` で始めた物は数えられず、エラーになる。
- 自分で書いた SQL（`raw_execute`・`raw_query`、`rawExecute`・`rawQuery`）は、今までどおり、トランザクションの外でも動く。
- `run_guarded`・`runGuarded` も同じ判定になった。別の接続のトランザクションの中の書き込みは、エラーになる。
- 次の関数を削除・変更した。
  - Python: `ambient_in_transaction`・`check_write_allowed_ambient` を削除した。`check_write_allowed` は、`ExecutionContext` を受け取る。
    `WriteOutsideTransactionError`・`WriteInReadOnlyContextError` を `litedbmodel_runtime.tx_options` から import している場合は、`litedbmodel_runtime` からの import に替える。
  - PHP: `ambientInTransaction()`・`checkWriteAllowedAmbient()` を削除した。`checkWriteAllowed()` は、`ExecutionContext` を受け取る。

Go: 同じく、生成したモジュールの書き込みは、トランザクションの外ではエラーになる。`Transaction` が関数に渡す `tx` で文脈を作り、その中で実行する。

```go
_, err := userrepo.CreateUser(rt.BindLeafTransport(exec, "postgres"), &id, &name) // 前
_, err := rt.Transaction(exec, "postgres", rt.DefaultTransactionOptions(), func(tx *rt.ExecutionContext) (any, error) { // 新
	return userrepo.CreateUser(rt.BindLeafTransport(tx, "postgres"), &id, &name)
})
```

- `SqlFailureOf` の `Kind` は、`write_outside_transaction`。`WithWriter()`・`WithReadOnly()` の中の書き込みは、`write_in_read_only_context`。
- 関数の中でも、`exec` で作った文脈の書き込みはエラーになる。
- 自分で始めたトランザクションは、`*sql.Tx` を `ContextForDB` に渡すと数えられる。`db.Exec("BEGIN")` で始めた物は数えられない。
- 自分で書いた SQL（`Run`・`Execute`・`RawExecute`）は、今までどおり、トランザクションの外でも動く。

#### `DBModel` の接続（TypeScript、#455）

- TypeScript の `DBModel`（PostgreSQL・MySQL）: 1 つの接続の設定で使う接続を、1 組の pool にまとめた。今までは、普段の文と、`getDBHandler()`・`getPool()`・middleware を登録している時の文で、
  別の pool を使っていた。
  - 普段の文にも効くようになった物: `getDBHandler().getPool()` に付けた受け口（`connect`・`error`）、差し替えた設定（パスワードなど）、`getPool().end()`。
  - 接続の数: 1 つの設定で、reader と writer のそれぞれで `max` まで。両方の使い方をしていた場合は、合計が減る。
  - `setConfig` の後に `initDBHandler` を呼ぶと、`DBModel` の普段の文も新しい設定に替わる。
  - `closeAllPools()` の後は、`DBModel` も `getDBHandler()` も、次に使う時に接続し直す。今までは、`setConfig` をやり直すまで `create` などと `getDBHandler()` がエラーになっていた。
  - `createPostgresDriver`・`createMysqlDriver` は、呼ぶたびに別の pool を持つ。今までは、同じ設定なら共有していた。
- TypeScript: 接続の設定の値の扱いを、`DBModel` の普段の文と `getDBHandler()` でそろえた。
  - `writerConfig` に書いていない値は、主の設定の値になる（`user`・`password` を含む）。`getDBHandler()` と、middleware を登録している時の文では、今までは既定値だった。
  - `max: 0` は 10、`timeout: 0` は 30 秒になる。普段の文では、今までは 0 をそのまま使っていた（MySQL では上限なし）。
  - MySQL の `keepAlive` は、指定しなければ mysql2 の既定（有効）になる。普段の文では、今までは無効だった。
  - MySQL で、空いている接続を待つ時間に、`getDBHandler()` でも上限（`timeout`、既定 30 秒）が付く。
- TypeScript: `litedbmodel/scp` の `withReadOnly()`・`withWriter()` の中で、`DBModel` のトランザクションの `create` が通るようになった。`update`・`delete` は、今までも通っていた。生成したコードの書き込みは、今までどおりエラーになる。

**利用者が対応する事**

- 次に当たる場合は、更新の前に、接続の設定に `preparedStatements: false` を指定する（「Fixed」の準備済みの文の項目）。
  1. PgBouncer を transaction の形で使い、`max_prepared_statements` を設定していない。
  2. Amazon RDS Proxy を使っていて、接続が 1 つの client に固定されるのを避けたい。
  3. アプリケーションを動かしたまま、表の定義を変える。
- `DBModel.transaction` の中で `getDBHandler()` を使っている場合は、`DBModel.execute` かモデルに替える。同じ pool から 2 本目の接続を取るため、同時のトランザクションが `max` に届くと、`timeout`（既定 30 秒）の後にエラーになる。
- `getPool()` に受け口を付けている場合は、その処理が普段の文の接続でも動いてよいかを確認する（例: `connect` で `SET search_path` を実行している）。
- `getPool()` で設定を差し替えている場合、`writerConfig` があれば writer の pool も差し替える。`closeAllPools()` と `setConfig` のやり直しの後は、受け口も設定も付け直す。

1.x から更新する場合:

- `writerConfig` に書いていない値は、既定値でなく主の設定の値になる。`user`・`password` も含む。既定値で動かしたい時は、明示して書く。
- 接続の合計の上限は「`max` × 設定を持つクラスの数」。`writerConfig` がある時は、reader と writer のそれぞれに掛かる。1.x では、host・port・database が同じクラスは 1 組を共有していた。
- `DBModel` と生成したコードの両方でトランザクションを開くと、別々に確定する。片方の取り消しは、もう片方に及ばない。

#### そのほか（#455）

- 引数と関連の名前に `await` は使えない（全部の言語、生成し直した後）。Rust では、操作の名前に `rt` も使えない。どちらも生成の時に失敗するので、別の名前にする。
- TypeScript・PHP・Rust: 終わったトランザクションの ctx で文を実行すると、トランザクションの外で実行されずに、エラーになる。
  トランザクションの中の処理は、終わる前に全て待つ。
- TypeScript: 自作の MySQL の接続（`mysqlConnectionPool` に渡す物）の `query` には、生成コードの読み取りで、SQL の文字列でなく
  `{ sql, typeCast }` が届く。文字列だけを受ける物は、両方を受けるように直す。
- Python（生成し直した後）: 自作の `Driver`・middleware が、整数の列で 64 bit を超える整数を返すと、失敗せずにその整数を返す。`MysqlDriver` では、
  今までどおり `TYPE_MISMATCH` になる。自作の `Driver` で失敗にする場合は、返す前に範囲を確かめる。
- Go: `context` の取り消しと期限が、トランザクションの外の文にも届く。取り消された書き込みはエラーになる。
  要求が終わった後も続ける書き込みには、`context.WithoutCancel(ctx)` を渡す。
- Go: `OpenPostgres` が返す `*sql.DB` の `conn.Raw` に渡る値は、`*stdlib.Conn` でなくなった。pgx の接続を直接使う場合は、
  自身で `sql.Open("pgx", dsn)` を開く。
- Go: MySQL で、引数の無い文も準備済みの文として実行する。接続ごとに、初めての文だけ往復が 1 回増える。
- Go: PostgreSQL で、middleware と logger に届く一覧の引数の型が、`[]any` から、整数は `[]int64`、文字列は `[]string`、真偽は `[]bool` になる。
  小数の一覧と、NULL を許す列の一覧は `[]any` のまま。型で分けている処理は、両方を受けるように直す。
- PHP: 接続の設定（`setConfig`）で開く SQLite の接続で、外部キーが有効になる。違反する書き込みはエラーになる。
- PHP: MySQL の接続の `prepare()` は、`RETURNING` のある文では `\PDOStatement` でない `MysqlReturningStatement` を返す。
- PHP: `LiveDb::postgres()` は、普通の `\PDO` を返す。この `\PDO` で `$1` の形の SQL を直接実行している場合は、`?` に直す。
- PHP: 内部の `PreparedStatements`・`PgLivePdo`・`TxConnectionAdapter`・`RetryClassifierFlags`・`disableRetryStringFallback()` を削除した。
- 上限付きの関連（`limit`）は、宣言した列と、関連のキーの列だけを返す（前は表の全部の列）。ほかの列を使う場合は `select` に加える。
  `compileRelationOp` などを列の型を渡さずに使い、列に入らない値（INT の列に 3000000000 や 1.5）を渡すと、
  PostgreSQL では、空の結果でなくエラーになる（#451）。

### Fixed

- **MySQL（全部の言語、2.3.12 まで。生成し直した後、#455）: 生成したコードの一括の書き込みで小数の最後の桁が変わる場合と、一覧の条件（`IN`）で在る行が見つからない場合があった。** 書いた値のまま保存し、見つかるよう修正した。
  当たる条件: FLOAT・DOUBLE と宣言した列に、有効数字が 14 桁以上の小数か、10^15 以上・10^-10 未満の数を、`createMany`・`updateMany`・一括の upsert か `IN` に渡した。`DBModel` の `find`・`updateMany` は当たらない。
  確認する事: 当たる列の値が元のデータと同じか。TypeScript・Go・Rust で、自分で書いた SQL に小数の一覧を渡す場合は、`JSON_TABLE` の列を DOUBLE か DECIMAL で読む（要素が文字列になる）。
- MySQL で、FLOAT・DOUBLE と宣言した文字の列に一括で書いた小数の字が、各言語の書き方に変わる（生成し直した後、#455）。例: 0.00001 は、前は `0.00001`、新は Python で `1e-05`、PHP で `1.0E-5`。数の列の値は変わらない。
- **PostgreSQL（全部の言語、2.3.12 まで。生成し直した後、#455）: `CHAR(n)` の列で、末尾に空白のある値をキーにすると、生成したコードの `updateMany` が行を更新せず、同じ長さの `CHAR(n)` 同士の関連で子が付かなかった。** どちらもエラーは出ていなかった。更新し、子が付くよう修正した。
  当たる条件: `updateMany` は、列から読んだ値（`"ab   "` のように、長さ n まで空白が付く）をそのままキーに渡した場合。空白を外して渡していた場合は当たらない。関連は、整数と `CHAR(n)` の 2 列のキーも含む。
  `DBModel` では、どちらも前の版と同じ（避け方は README の「Values in generated code」）。
- PostgreSQL（全部の言語、生成し直した後、#455）: 列を `CHAR` と宣言し、実際の列が `VARCHAR`・`TEXT` の場合は、一括で書く値の末尾の空白が無くなり、一覧の条件（`IN`）と `updateMany` が、末尾の空白だけが違う行にも当たるようになる。エラーは出ない。宣言を、実際の列の型に合わせる。
- PostgreSQL（全部の言語、生成したコードは生成し直した後、#455）: `JSONB` の列をキーにした `updateMany` と、配列の列をキーにした `DBModel` の `updateMany` が、`operator does not exist` で失敗していた。キーにできるよう修正した。
- **PHP（2.3.12 まで。2.2.0 でも確認、#455）: 小数を 1 つずつ渡す書き込みと条件で、値が 14 桁に丸められていた（PHP の設定 `precision` の桁数）。** どの DB でも、全部の桁を渡すよう修正した。コードの変更は不要。
  当たる条件: PHP の float を、生成したコードか、`execute`・`run` などに渡した（MySQL・SQLite の一括の書き込みを除く）。桁が 14 以下の値と、文字列で渡す DECIMAL は当たらない。
  確認する事: 小数の列の値が元のデータと同じか。丸められた値で保存した行は、全部の桁で探すと見つからなくなるので、必要なら書き直す。
- **Python（MySQL、2.3.12 まで。生成し直した後、#455）: 2^63 以上か -2^63 未満の整数を一括で書くと、違う値が保存される場合と失敗する場合があり、`IN` などのキーに渡すと、在る行が見つからなかった。** 書いた値のまま保存し、見つかるよう修正した。
  当たる条件: DECIMAL の列では、2^63 以上の整数を `updateMany` で、10^25 のような大きい整数を `createMany`・`updateMany`・一括の upsert で書くと、違う値になる。`BIGINT UNSIGNED` の列では、`updateMany` だけが失敗する。
  確認する事: 整数として宣言した DECIMAL の列に、そのような値を一括で書いていた場合は、元のデータと同じか。
- **TypeScript（MySQL、2.3.12 まで、#455）: NaN と無限大を `create`・`createMany` などで書くと、エラーにならずに NULL が入っていた。** 書かずに、列の名前を示して失敗するよう修正した。
  確認する事: 小数の列に、覚えの無い NULL が無いか。
- TypeScript（生成したコード）・Python・PHP・Rust（2.2.0〜2.3.12）: PostgreSQL で、複合キーの関連を読み取る時、親または途中の段の行が 0 行だとエラーになっていた。
  空の結果を返すよう修正した（#449）。
- TypeScript（生成したコード）・Go・Rust・Python・PHP（2.0.1〜2.3.12）: PostgreSQL で、列の型が決まっていない `= ANY(?)` に渡す値が 0 個だと、文字列以外の列でエラーになっていた。
  空の結果を返すよう修正した。
  `@behavior` のメソッドを自身で記述し、関連や `IN` の検索を行っている場合が対象で、型を宣言したモデルから生成したコードは影響しない（#450）。
- 生成（2.2.0〜2.3.12）: `select` に関連のキー列が無いと、`with` で指定した関連がエラーにならず空で返っていた。生成の時にエラーにするよう修正した。
  エラーになった場合は、表示されたキー列を `select` に加えて生成し直す（#448）。
- 生成したコードの関連（生成し直した後、#455）:
  - PostgreSQL（2.3.12）: UUID・NUMERIC（DECIMAL）の列をキーにした関連が、`operator does not exist: uuid = text`・`numeric = text` のエラーになっていた。
    読めるよう修正した。誤った値は返していないので、データの確認は不要（#457）。
  - Go・Python: 端数のある小数と文字列のキー（`1.5` と `"1.5"`）の子が、付いていなかった。ほかの言語と同じく付くよう修正した。
  - 数・真偽の列を親、文字列の列を子にした関連は、DB と言語によって子が付かないか失敗する。生成の時に、その関連の名前を挙げて警告する。
    2 つの列を同じ型で宣言する。
  - Python（MySQL）: 小数の秒の桁数が違う列（`DATETIME(3)` と `DATETIME(6)`）どうしの関連は、ほかの言語と同じく付かなくなる。桁数をそろえる。

- TypeScript・Python・PHP: MySQL で、`RETURNING` を使う書き込みをトランザクションの外で実行して失敗し、取り消し（`ROLLBACK`）も失敗すると、
  書き込みの失敗の代わりに取り消しの失敗が返っていた。書き込みの失敗を返すよう修正した。
  TypeScript・Python では、トランザクションを終えられなかった接続を捨て、次の処理に渡さないようにした。
- Python: SQL が失敗した時に、カーソルを閉じていなかった。閉じるよう修正した。
- Go: 書き込んだ行の数を取得できなかった時に、0 行として返していた。エラーを返すよう修正した。
- TypeScript・Python・PHP: 接続の設定を閉じる処理（`close`）で、接続を閉じる時のエラーを返していなかった。
  全ての接続を閉じた後に、最初のエラーを返すよう修正した（Go は修正前から返している。以上 #453）。

- Go: MySQL で `RETURNING` を使う書き込みが取り消された場合も、トランザクションを必ず終えるようにした。終えられない接続は捨て、次の処理に渡さない。
- Go: MySQL の接続を pool から取り出す時に、接続が切断されていないかを確認するようにした。切断されていれば接続し直す（以上 #454）。
- PHP: 接続の設定（`searchPath`・`queryTimeout`・`charset`）を、SQL の実行が失敗した後も元に戻すようにした。
  `keepAlive` を使う場合の永続の接続は、これらの設定が同じ接続だけで共有する（設定の種類ごとに 1 本になる）。
- Go: `PgPoolFactory` が、環境変数 `PGSSLMODE` に従うようにした。`PGSSLMODE` を指定している利用者は、更新で指定どおりに暗号化される。
  指定が無い時は `prefer` になり、サーバーが TLS に対応していれば暗号化する（今までは常に暗号化しなかった）。
- PHP: トランザクションの再試行で接続し直した時も、接続の設定（`searchPath`・`queryTimeout`・`charset`）を付けるようにした。

- PostgreSQL で、列の型を渡さずに使った上限付きの関連と `tupleIn` が、値が 0 個の時にエラーになっていた。空の結果を返すよう修正した（#451）。
- PHP: 普通の `\PDO`（`new \PDO('pgsql:…')`）を `Leaves::withTransport` に渡すと、PostgreSQL で SQL の引数が渡らなかった。
  普通の `\PDO` でも引数が渡るよう修正した（#455）。
  当たる条件は、2.3.12 までの版で、普通の `\PDO` と PostgreSQL を組み合わせて使う場合。読み取りは 0 件になり、追加・更新は値が
  NULL になり、エラーにならなかった。該当する場合は、書き込んだ値を確認する。`LiveDb::postgres()` と接続の設定（`setConfig`）で開いた接続、MySQL・SQLite は影響しない。
- Python: 既定の設定で開いた `sqlite3` の接続を `SqliteDriver` に渡すと、トランザクションの外の書き込みが確定されなかった。
  生成したコードの書き込みは、`transaction()` の中で実行すると確定される（外ではエラーになる。「Changed」を参照）。
  自分で書いた SQL（`raw_execute`）は、外では文ごとに確定するよう修正した（#455）。
  当たる条件は、2.3.12 までの版で、`isolation_level=None`（または `autocommit=True`）を指定せずに開いた接続を渡し、自分で `commit()` を呼んでいない場合。
  書き込みは成功として返るが、ほかの接続から見えず、接続を閉じると失われていた。該当する場合は、保存されているはずの行があるかを確認する。
  - 書き込みが失敗した時に、トランザクションを開いたまま残していたのも修正した。
  - トランザクションの外の `raw_execute` を、`with conn:` の最後の例外や、自分で呼ぶ `conn.rollback()` でまとめて取り消す使い方はできなくなる。
    まとめて取り消す場合は、`transaction()` を使う。1 件ずつ多くの行を書く処理も、確定の回数が増えて遅くなるので、`transaction()` でまとめる。
  - 自分で `BEGIN` を実行したトランザクションの中と、`autocommit=False` の接続では、今までどおり、自分で確定する。
- Python: SQLite で、`WITH` で始まる追加・更新・削除の件数（`changes`）が `-1` になっていた。書き込んだ行の数を返すよう修正した。
  表の作成など、行を書かない文の `changes` は `0` になる（#455）。
- PHP: エラーを例外にしない設定（`\PDO::ATTR_ERRMODE`）の接続で、書き込みとトランザクションの失敗を知らせていなかった。例外を投げるよう修正した（#455）。
- PHP: SQLite で、SQL の引数より少ない値を渡すと、足りない値を NULL として実行していた。エラーにするよう修正した（#455）。
- PHP・Python: PostgreSQL で、自身で書いた SQL を `rawExecute`・`rawQuery`（Python は `raw_execute`・`raw_query`）で実行し、`$2`・`$1` のように番号が順でないと、
  値が入れ替わっていた。番号のとおりに渡すよう修正した。同じ番号を 2 回以上使えるようにした。番号が 1 から順の SQL と、生成コードは影響しない（#455）。
- PHP: 自身で始めたトランザクションの中で `transaction()` を呼ぶと、始めていたトランザクションが終わっていた（MySQL では始める時に確定されていた）。
  何も実行せずにエラーを返すよう修正した（#455）。
- PHP: PostgreSQL で、接続の設定（`setConfig`）で開いた接続が切れた後、`transaction()` が接続し直さず、process を起動し直すまで失敗し続ける場合があった。
  MySQL と同じく、接続し直すよう修正した（#455）。
- PHP: 接続の設定に `queryTimeout`・`searchPath`・`charset` のどれかを付けた接続が切れた後も、`transaction()` が接続し直さなかった（PostgreSQL・MySQL）。
  接続し直すよう修正した（#455）。
- PHP: PostgreSQL で、`$$…$$` の中や、`'\'` の後の文字列にある `?` を、引数の場所と取り違える場合があった（PHP 8.3 以前）。取り違えないよう修正した（#455）。
- PHP: SQLite の読み取りが途中で失敗した時に、それまでに読んだ行だけを返していた。エラーを返すよう修正した（#456）。
- PHP: MySQL の接続で `keepAlive` を使うと、接続できなかった。使えるよう修正した（#455）。
- Rust: 独立した 2 つ以上の関連を持つ読み取りが、`NO_AMBIENT_CONTEXT` で失敗していた。成功するよう修正した（#455）。
- Rust: 名前付きの DB の方言が既定の DB と違う時、middleware を登録すると、既定の DB の placeholder で SQL を送っていた。
  文を送る DB に合わせるよう修正した（#455）。
- Go: トランザクションの中で、文を並行に実行するとエラーになる場合があった。1 つずつ順に実行するよう修正した（#455）。
- TypeScript: middleware を登録している時も、接続の設定の `queryTimeout` を使うようにした。
  MySQL で、接続の切断として扱う失敗に漏れがあったのを修正した（以上 #455）。

- TypeScript（PostgreSQL）: `DBModel` の普段の文は、2.2.0 から、準備済みの文を既定で使わなくなっていた。1.x と同じに、既定で使うよう戻した。同じ SQL の 2 回目から使う。
  生成したコードの既定は変わらない（指定した時だけ使う）。
- TypeScript（MySQL）: `writerConfig` に書いた `queryTimeout` が使われず、主の設定の値になっていた。書いた値を使うよう修正した。
- TypeScript: `createDBBase` の基底クラスなど、別の設定の `withWriter()` の中で、`create` が PostgreSQL・MySQL では `WriteInReadOnlyContextError` になっていた。`withWriter()` が断るのは、同じ設定の書き込みだけにした。
- TypeScript: 1 つの pool を閉じる時に失敗すると、`closeAllPools()` がほかの pool を開いたままにしていた。残りも閉じてから、失敗を返すよう修正した。`getPool().end()` で先に閉じた pool は飛ばす。
- TypeScript: `DBModel` の関連の結果に、SQL が内部で使う列が混ざっていたのを修正した。無くなる欄は、PostgreSQL の複合キーの
  関連の `_unnest_<表>_<キー>` と、MySQL・SQLite の `limit` 付きの関連の `_rn`。この名前の欄を自身で読んでいなければ、コードの変更は不要（#455）。
- TypeScript（PostgreSQL）: 表に別名（`@model('users AS u')`）か schema（`@model('public.users')`）を付けたモデルへの関連が、SQL の構文エラーになっていた。
  複合キーの関連と `limit` 付きの関連（別名では、単一キーの関連も）を使えるよう修正した（#455）。
- TypeScript（MySQL・SQLite）: 複合の主キーを持つモデルが `select` に主キーの列を書いていると、`findById` が「列の名前があいまい」のエラーになっていたのを修正した（#455）。
- MySQL（生成し直した後、#455）: Go・Python・PHP・Rust の生成した `createMany` で、真偽の列があると、値を整数に直せずに失敗していた。書けるよう修正した。
- MySQL（生成し直した後、#455）: 整数・真偽と宣言した列に、数でない文字列（`'abc'`・空の文字列など）を `updateMany` で書くと、エラーにならずに NULL が入っていた。失敗するよう修正した。
  `createMany` と一括の upsert は前から失敗するが、文が `Invalid JSON value for CAST …`（エラー番号 3156）に変わる。

### Added

- 全部の言語: DB の失敗の種類と制約、driver の元の失敗を取り出す関数を追加した（#455）。
  `sqlFailureOf`（TypeScript）・`SqlFailureOf`（Go）・`sql_failure_of`（Python・Rust）・`SqlFailure::of`（PHP）。Go・Rust の生成コードの失敗から取り出すには、生成し直す。
- TypeScript: 接続の設定に `preparedStatements` を追加した。PostgreSQL で、同じ SQL を 2 回目から準備済みの文として実行するかどうかを選べる（#452）。
  指定しなければ、`DBModel` は使い、生成したコードは使わない（2.2.0〜2.3.12 の `DBModel` は、普段の文では使っていなかった。「Fixed」を見る）。
  - 生成したコードで使う: 接続の設定か、`pgConnectionPool(pool, { preparedStatements: true })` で指定する。データベースが毎回 SQL を解析しなくなる。
  - `DBModel` で使わない: `preparedStatements: false` を指定する。準備済みの文を許さない接続の場合や、アプリケーションを動かしたまま表の定義を変える場合に必要になる。
    使ったままだと、表の定義を変える前に準備した文が、接続が閉じるまで `cached plan must not change result type` で失敗することがある（README の「PostgreSQL prepared statements」）。

### Performance

- Go: SQLite の driver（modernc.org/sqlite）を 1.50.0 に上げた。同じ SQL を実行するたびに準備し直していたのを、準備済みの文を再利用するようにした（#411）。

- TypeScript（MySQL）: `queryTimeout` を指定した `DBModel` の文で、接続を借りるたびの `SET` と、返すたびの戻しを無くした。接続ごとに 1 回だけ設定する。同じ機械の DB で、主キーで 1 件を読む時間が半分以下になった。
- TypeScript（PostgreSQL）: `DBModel` の普段の文は、準備済みの文を使う形に戻したので、主キーで 1 件を読む時間が 15〜20% 短くなった（同じ機械の DB）。
- TypeScript（PostgreSQL）: `DBModel` の複合キーの関連で、結合に使う列を読まないようにした。親子孫を読む時間が、100 件・1,000 件・10,000 件の
  どれでも 15〜19% 短くなった（同じ機械の DB で計測）。単一キーの関連の SQL は変わらない（#455）。
- Python・PHP: `transaction()` が、SQL のほかにする処理を減らした（SQLite で、1 回あたり Python は約 2 マイクロ秒、PHP は約 1 マイクロ秒。#455）。

### Documentation

- 外から受け取った値は、渡す前に型を確かめることを README に記載した（TypeScript・Python・PHP）。
- 生成コードが返す値の形（「Values in generated code」）と、DB の失敗の見分け方（「Database Failures」）を README に記載した（#455）。

## [2.3.12] - 2026-12-23

**Go・Rust・Python・PHP の runtime が誤った結果を返す不具合を 3 件修正した。該当する言語を使用している場合は、2.3.12 に更新する。生成コードの再生成は不要。**

### Fixed

- PHP（2.2.0〜2.3.11）: SQLite・MySQL で、`RETURNING` の無い書き込みの結果の `lastInsertRowid` が常に `0` だった。採番された値を返すよう修正した。
  この値を使用している場合は、2.3.12 に更新する（#444）。
- Go・Rust・Python・PHP（2.0.1〜2.3.11）: PostgreSQL で、列の型を宣言していないキーの配列に 2^31 以上の整数があると、エラーになっていた。
  `@behavior` のメソッドを自身で記述し、BIGINT のキーで関連や `IN` の検索を行っている場合は、2.3.12 に更新する（#445）。
- Go（2.0.1〜2.3.11）: PostgreSQL で、列の型を宣言していないキーの配列に整数値と小数が混在すると、小数に一致する行が返らなかった。
  `@behavior` のメソッドを自身で記述し、小数の列をキーにしている場合は、2.3.12 に更新する（#446）。

### Performance

- Go: 関連の読み取りで、結合のたびに行っていた全行の複製を廃止した。
- Go: 配列の引数（関連のキー、`createMany`・`updateMany` などの行）を、値の複製や中間の値への変換を行わずに渡す。
- Rust: 配列の引数を JSON にする時に、要素を複製しない。
- Go: 準備済みの文を再利用する時に、SQL の種別を判定しない。

## [2.3.11] - 2026-12-23

**behavior-contracts を 0.13.34 に更新した。`bc generate` の生成物を使用している場合は、更新後に再生成が必要。**

### Security

- Go の module の golang.org/x/text を 0.41.0（GO-2026-5970・GO-2026-6629 の修正版。不正な入力による無限ループと panic）、
  golang.org/x/sys を 0.44.0（GO-2026-5024 の修正版。Windows の文字列の長さの桁あふれ）に引き上げた。
- Rust の `livedb` の feature の futures-util の下限を 0.3.7 に引き上げた（RUSTSEC-2020-0059・RUSTSEC-2020-0062 の修正版。データ競合）。
- Rust の `livedb` の feature の rust_decimal の下限を 1.10.0 に引き上げ、RUSTSEC-2026-0178 に該当する tokio-postgres 0.6 以前を範囲から除外した（サービス停止）。
- Python の extra `test` の pytest の下限を 9.0.3 に引き上げた（GHSA-6w46-j5rx-g56g の修正版。一時ディレクトリの扱いの不備）。
  pytest 9.0.3 は Python 3.10 以上を要求するため、Python 3.9 では extra `test` を導入できない。ランタイム本体は、これまでどおり
  Python 3.9 で使用できる。

### Changed

- behavior-contracts を 0.13.3 から 0.13.34 に更新した（npm・Go・Rust。#440）。
  - `bc generate` の生成物を再生成し、各言語の litedbmodel のランタイムを同時に 2.3.11 に更新する。再生成するまで、`bc check` は
    差分を報告する。
  - behavior-contracts を自身の `dependencies` に置いている場合は、`0.13.34` に固定する。
- Python・PHP の生成物で、`createMany`・`updateMany` などの行の配列の引数は、宣言に無いキーを除外し、省略された nullable の列を
  `null` として扱う。MySQL・SQLite に渡す JSON の引数は、キーの順序が変わることがある。実行する SQL と書き込まれる値は同じ。
- デコレーターで宣言したモデルとエンドポイントは、変更せずに再生成できる。`@behavior` のメソッドを自身で記述している場合は、
  次の記述が生成時にエラーになる。全ての項目は behavior-contracts の CHANGELOG に記載がある。
  - 引数の既定値（`a = 1`）。`a?: T` と宣言し、本体で `a ?? 1` と記述する。
  - 省略可能な配列への `map`・`filter`・`some`・`reduce`。`(xs ?? [])` とするか、`null` の検査で分岐する。
  - 省略可能なメンバーの `x === null`。`x == null` とする。欠損を `null` として返す場合は `return v ?? null` とする。
  - Unicode フラグの無い正規表現。`/\S/u` のように `u` を付ける。
  - 並べ替えていない `Object.keys(m)` の順序の使用。`Object.keys(m).toSorted()` とする。
  - 宣言した型に無いメンバーを持つ値を `@leaf` に渡すこと。必要なメンバーだけを渡す（`L.read({ id: row.id })`）。
  - `int` と `float` が混在する算術と大小の比較。`x * 100.0` のように型をそろえる。
  - 同じ class の `@behavior` のメソッドの `this.m(...)` での呼び出し。共通の処理は、`@behavior` を付けないメソッドに移す。

### Fixed

- 真偽値などを返す `@leaf` の呼び出しを `&&`・`||`・`??` の右辺に直接記述すると、条件に関わらず実行されていた。該当する `@behavior` は、
  再生成すると修正される。

## [2.3.10] - 2026-12-22

**同じ名前の class のモデルが複数ある場合に、relation が別のモデルを読む誤りを修正した。**

### Fixed

- 別々のファイルや DB に同じ名前の class のモデルがあると、`@hasMany`・`@belongsTo`・`@hasOne` が、宣言した相手ではなく、後から
  登録された同名のモデルを読んでいた（#437）。relation は、宣言に渡した列を持つモデルを読む。SCP の relation も同じ。

## [2.3.9] - 2026-12-22

**`create`・`createMany`・`update`・`updateMany` で、値が `undefined` の列を書き込まないようにした。日時の残る誤りを修正した。**

### Changed

- 値が `undefined` の列を、`SKIP` と同じく書き込みの対象から除外する（#430）。`create`・`createMany` は列の既定値になり、
  `update`・`updateMany` は現在の値を保つ。これまでは、列の種類・操作・DB によって、`NULL` を書き込む場合と除外する場合が
  あった。`NULL` を書き込むには `null` を指定する。1.2 系の動作は変更しない。

### Fixed

- PostgreSQL のセッションの時間帯が UTC 以外の場合に、次の日時の値がずれていた（#427）。
  - `QUERY` を持つモデルへの、複合キーまたは `limit` 付きの relation のキー
  - `@column.datetimeArray` の `timestamptz[]` の列への `createMany`・`updateMany`
- SQLite・MySQL の `@column.datetimeArray` の列を、PostgreSQL の配列の形式で書き込んでいた（#435）。SQLite では読み出すと空の
  配列になり、MySQL ではエラーになっていた。2.3.8 以前で SQLite に書き込んだ値は、`{…}` の形式の文字列で DB に残っている。
  読み出すには、JSON の配列の形式（`["…",null]`）に変換する。
- `@column.datetimeArray` の列に、文字列の配列を `createMany`・`updateMany` で書き込むと、エラーになっていた。
- PostgreSQL の `createMany`・`updateMany` で、型の宣言の無い列の値が全ての行で `null` の場合に、エラーになっていた（#433）。
- Rust の runtime が、`Z` またはオフセットの付いた日時の文字列を、PostgreSQL の引数として受け付けていなかった（#428）。

### Notes

- `timestamptz` の値の形とセッションの時間帯は、言語間の保証に含めない（#429）。生成物で `timestamptz` を扱う場合は、
  セッションの時間帯を UTC にする。詳細は docs/architecture.md の 13 節に記載した。
- `filter` の列に表の名前を付けると、`updateMany` と複合主キーの `findById` がエラーになることを README に記載した。

## [2.3.8] - 2026-12-22

**PostgreSQL の日時の値、配列・整数の値、SQL の中のプレースホルダーの判定などの誤りを修正した。**

### Fixed

- PostgreSQL のセッションの時間帯が UTC 以外の場合に、`createMany`・`updateMany`・条件・キーの日時の値がずれていた。
  日時の値を列の型（`timestamp`・`timestamptz`）として解釈する。残る経路は #427 に記載した。
- 日時・UUID・真偽値などの列の条件に `null` を指定した場合に、`IS NULL` としていなかった。
- PostgreSQL の文字列の配列で、空の文字列・`null` という文字列・前後の空白が、別の値として保存されていた。
- 型を宣言していない列で、32 ビットを超える整数、または整数と小数が混在する一括の書き込みが失敗していた。
- 複数の種類の DB を使用するプロセスで、配列と JSON の列が、後から開いた DB の規則で読み取られていた。
- SQLite・MySQL の `@column.numericArray` が、小数を切り捨て、`null` を 0 にしていた。
- `hasOne`・`belongsTo` に複数の行が一致した場合に、並び順の最初の行ではなく最後の行を返していた。
- `DBModel.execute` の `rowCount` が、PostgreSQL・MySQL の更新・削除で 0 になっていた。
- middleware を登録した場合に、PostgreSQL の deadlock と直列化の失敗を再試行していなかった。
- `find` の `limit: 0` が、`findHardLimit` を設定した場合に適用されていなかった。
- SQLite の `onConflictIgnore` が、指定した列の重複以外の制約の違反も無視していた。
- `QUERY` を持つモデルへの `limit` 付きの relation と、そのモデルの `buildSelectSQL` が、`QUERY` を使用していなかった（#426）。
- `litedbmodel` の値（`dbNull()`・`sql` など）を `litedbmodel/scp`・`litedbmodel/drivers` に渡した場合に、正しく認識されなかった。
- SQL の中のプレースホルダーの判定から、PostgreSQL の E の引用符とドル引用符の中を除いた。5 言語の判定をそろえた（#425）。
- Go・Rust の runtime が、日時の値の秒未満を捨てていた。Go は `DATE` の列に `00:00:00` を付けていた。
  Go の SQLite の日時の列は、driver が日時の値に変換するため、保存した文字列の書式（`T`・`Z`）は戻らない。
- Go の runtime が、64 ビットの整数の範囲を超える小数を、誤った整数に変換していた。
- Python の runtime で、SQLite の `COMMIT` が失敗した後に、トランザクションが開いたまま残っていた。
- PHP・Python の runtime が、PostgreSQL の SQL の文字列の中の `$1` などを、プレースホルダーとして扱っていた。

### Notes

- 日時の列を使用する生成物と、SQLite の `onConflictIgnore` を使用する生成物は、`bc generate` で作り直す。

## [2.3.7] - 2026-12-22

**mysql2 の宣言の下限を、GHSA-f763-mv98-7rv9 の修正版 3.25.0 に引き上げ、mysql2 の TLS・公開鍵の設定を指定できるようにした。**

### Security

- `peerDependencies`・`devDependencies` の mysql2 の下限を `^3.25.0` にした（GHSA-f763-mv98-7rv9・high の修正版）。
  これまでの下限 `^3.23.1` は、修正前の版を範囲に含んでいた。mysql2 3.24.6 以前を使用している場合は、3.25.0 以上に更新する。
- lockfile（`package-lock.json`）の mysql2 を 3.24.6 から 3.27.0 に更新した（#420）。

### Added

- `DBConfig.mysql2`（`ssl`・`serverPublicKey`・`allowPublicKeyRetrieval`）を追加した。値は `mysql2` にそのまま渡し、
  指定しない項目は `mysql2` の既定のままとする。mysql2 3.26.0 以降は、TLS なしの接続で `caching_sha2_password`
  （MySQL 8 の既定の認証）を既定で拒否する。これまでの litedbmodel には、この 3 つを指定する方法が無かった。
  `serverPublicKey`・`allowPublicKeyRetrieval` が有効なのは mysql2 3.26.0 以上で、3.25.x では警告が出て無視される。

### Fixed

- 条件を連結するときに、必要な括弧を付けるようにした。既に括弧で囲まれた条件と、括弧が不要な条件の SQL は変わらない。
  relation の `where` に該当する条件を宣言している場合は、`bc generate` で生成物を作り直す（5 言語共通。runtime の変更はない）。
- 条件の値の束縛と、PostgreSQL の v1 の driver のプレースホルダーの変換で、引用符の中の文字をプレースホルダーとして扱わないようにした（#423）。
- `updateMany` の値と key に、`create`・`update` と同じ列の変換を適用するようにした。
- SQLite の接続を 1 件ずつ順に貸し出し、重なった `transaction()` を順に実行するようにした。トランザクションの外の文は、
  進行中のトランザクションの終了を待つ。待ち時間の上限は `DBConfig.timeout`（既定 30 秒）で、超えた場合は例外とする。
- `BEGIN` に失敗した場合は `ROLLBACK` を発行しないようにした。
- SQLite のトランザクションの中で、`WITH` で始まる一部の読み取りが結果を返さなかった問題を修正した。

## [2.3.6] - 2026-12-10

**rust の依存の advisory（RUSTSEC-2026-0459・RUSTSEC-2023-0071・RUSTSEC-2026-0592・RUSTSEC-2026-0002・RUSTSEC-2026-0253）を修正した。**

### Security

- `litedbmodel_runtime` の rusqlite を 0.41（libsqlite3-sys 0.39.1。RUSTSEC-2026-0459 の修正版）にした。
- `litedbmodel_runtime` の `livedb` の feature の sqlx を 0.9.1 にし、MySQL の RSA 認証を保つため `mysql-rsa` を有効にした。rsa は 0.10.0 に解決される（RUSTSEC-2023-0071 の修正版）。
- `livedb` の feature に url の下限 2.5.9 を宣言した（RUSTSEC-2026-0592 の修正版）。
- `rust/orm_bench_sdk`（公開しない）の rusqlite を 0.41、mysql を 28（lru 0.18 以上。RUSTSEC-2026-0002・RUSTSEC-2026-0253 の修正版）にした。
- 修正版の無い chrono（RUSTSEC-2026-0543）は変更していない（#418）。

## [2.3.5] - 2026-12-10

**rust の公開しない crate の serde_json の advisory（RUSTSEC-2026-0649・RUSTSEC-2026-0650・RUSTSEC-2026-0659）を修正した。**

### Security

- `rust/livedb_runner`・`rust/orm_bench`・`rust/orm_bench_sdk`・`rust/orm_bench_common` の serde_json の宣言の下限を 1.0.157 にし、
  各 Cargo.lock の serde_json を 1.0.157 に更新した。公開している `litedbmodel_runtime` は serde_json に依存しない（#415）。

## [2.3.4] - 2026-12-05

**間接の依存の minimatch の脆弱性（GHSA-3924-r96c-gp9w）を修正した。**

### Security

- lockfile（`package-lock.json`・`benchmark/package-lock.json`）の minimatch を 11.0.8 から 11.0.10 に更新した。
  minimatch 11.0.6〜11.0.9 に、共有のマッチャーのキャッシュで proto のキーがキーの重み付けを回避できる脆弱性
  （GHSA-3924-r96c-gp9w・low）があった。minimatch は開発時の依存（eslint・glob）の間接の依存で、公開物の実行経路には含まれない（#412）。

## [2.3.3] - 2026-12-02

**Go ランタイムが SQLite のファイルを開けるようにし、nullable の列の write と read の行の組み立てを修正し、behavior-contracts を 0.13.3 に統一した。**

### Added

- Go ランタイムに、SQLite のファイルの DB を開く `OpenSqlite` を追加した。`journal_mode`・`synchronous`・
  `busy_timeout`・`foreign_keys` の PRAGMA を、modernc の DSN の `_pragma` で接続プールの全接続に適用する（#404）。

### Fixed

- write の引数・レコード（`values`・`set`・`createMany`・`updateMany`）の型が、nullable の列でも `T` だった。NOT NULL
  の有無を列の宣言から導き、nullable の列は `T | null` にする。`executeSQL` の params を `(WireValue | null)[]` にし、NULL を
  束縛できる。Go・Rust の runner の型は `*T`・`Option` に揃えた（#405）。
- Go ランタイムの read が、行を中間の `Obj`（map）に組み立ててから wire の行へ変換していた。`Execute` の経路の行を
  `wire.WireValue` に揃え、map を経ずに wire の行へ直接組み立てる。`RawExecute` は境界で bc の行へ戻す（#406）。

### Changed

- behavior-contracts を 0.13.3 に統一した（npm `0.13.3`・`go/go.mod` の `require` `v0.13.3`・Rust `0.13.3`）。bc 0.13.3 で
  生成物（5 言語の conformance・bench のモジュールと共有の wire のモジュール）を再生成した。

## [2.3.2] - 2026-11-21

**npm の利用者が `litedbmodel/scp` の `Db` を呼ぶ behavior から生成できるようにし、behavior-contracts を 1 つの版に固定した。**

### Fixed

- npm の litedbmodel を導入した利用者が、`litedbmodel/scp` の `Db` を呼ぶ `@behavior` のメソッド（`emitBehaviorModule` の
  出力と同じ形）から `bc generate --from` を実行すると、`'Db' is not a statically resolvable binding` で失敗していた。
  `@leaf` はデコレーターで、宣言ファイル（`dist/scp/index.d.ts`）には残らないため、bc が `Db` を leaf のクラスと識別
  できなかった。`exports` の `./scp` に export の条件 `behavior-contracts-source`（`./src/scp/index.ts`）を置き、`files` に
  `src` を加えた。bc は 0.13.1 からこの条件でソースを読む。利用者の `tsc` と Node.js の実行は、従来どおり `dist` を使う（#401）。
- `dependencies` の behavior-contracts を、範囲（`^0.12.0`）ではなく `0.13.1` に固定した。範囲では、利用者が範囲内の
  新しい版の生成器を受け取り、各言語のランタイムと呼び出しの形が合わない生成物が出る可能性があった。また、利用者の
  木に behavior-contracts が 2 つ導入されると、bc が `Db` を識別できない。利用者が behavior-contracts を自身の
  `dependencies` に置く場合は、範囲ではなく同じ版（`0.13.1`）に固定する（#401）。

### Changed

- behavior-contracts を 0.13.1 に統一した（npm `0.13.1`・`go/go.mod` の `require` `v0.13.1`・Rust `0.13.1`）。bc 0.13.1 で生成物を再生成した（差分は
  `go/litedbmodel_runtime/wire/wire.go` のコメントの 1 行）。
- `.npmignore` の `src/`・`docs/` の行を削除した（`files` が優先されるため効果は無く、公開の内容と記載が食い違っていた）。

## [2.3.1] - 2026-11-20

**条件の組み立て・値の埋め込み・接続の設定・公開の workflow の欠陥を修正した。**

### Fixed

- 条件の配列に同じキーの要素（2 個目の `or()`・同じ列の 2 個目の条件・2 個目の `exists()` など）があると、前の要素が
  WHERE から消えていた。各要素を AND の 1 項として保持する。relation の条件の結合と、SCP の宣言 endpoint の条件の
  組み立ても同じ規則に揃えた。
- `?` を含む条件のキーで、値の数がキーの `?` の数と異なる場合に、後ろの条件の値が別の `?` に束縛されていた。
  数が一致しない場合は例外を送出する。値が `true`・`false`・`null` の場合と、`sql` タグに boolean を埋め込んだ場合も、
  値を `?` に束縛する。
- `DBModel.groupByProperty` が、値が `constructor`・`__proto__` の行で例外を送出し、`hashByProperty` が値が
  `__proto__` の行を落としていた。
- 対象のモデルが `@model({ filter })` を持つ場合に、`limit` 付きの hasMany の読み込みだけ filter が適用されていなかった。
- SCP の宣言 endpoint の生成物（5 言語）の relation が、relation の `where` と対象のモデルの `@model({ filter })` を適用していなかった。
- `litedbmodel/drivers` の JSON の補助関数（SQLite の `jsonStringArray`・`jsonObject`・`jsonIntArray`、MySQL の
  `mysqlJson*`）が、値を SQL の文字列の規則で encode せずに文面へ埋め込んでいた。SQLite は `'` を二重化し、MySQL は
  UTF-8 の 16 進の literal として埋め込む。数値の補助関数（`pgIntArray`・`pgNumericArray`・`*TimeAfter`・`*DayAfter`）は、
  有限の数でない値を例外とする。
- v1 の driver（PostgreSQL・MySQL）の接続プールの cache が `host:port/database` だけを key にしており、user・password の
  異なる設定（`writerConfig` など）が最初の設定の接続プールを共有していた。接続プールを作る設定の全項目を key にする。
- rust の `PostgresDriver::connect` が、接続文字列の `sslmode` を接続プールの設定に写していなかった。`sslmode=require`
  を指定した場合に、TLS なしで接続していた。指定を写し、TLS で接続できない場合は接続を失敗とする。
- php の `routedTransaction` が、接続プールの session の設定（`queryTimeout`・`searchPath`・`charset`）を適用せずに
  transaction を実行していた。transaction の接続を writer の接続プールから取り出し、終了時に session の設定を戻す。
- 公開の workflow（npm・PyPI・crates.io）の `workflow_run` の起動の条件が、起動元の run がこのリポの `release.yml` で
  あることを確認していなかった。起動元の event・リポジトリ・workflow の path を確認する。
- `npm-audit-remediate.yml` が、依存を導入・実行する段と、書き込みの権限で push・issue の作成を行う段を、同じ job で
  実行していた。依存を実行する job を読み取りの権限だけにし、push・issue の作成を別の job に分けた。書き込みの job は
  lockfile 以外の変更を含む差分を適用しない。

### Changed

- **`@model({ filter })` を、モデルの既存の行を対象にする全ての操作に適用する。** `find`・`findOne`・`count` に加えて、`findById`・`update`・`delete`・`updateMany`、対象のモデルへの relation の読み込み、SCP の宣言 endpoint の生成物（read・update・delete・`updateMany`・`deleteMany`）にも適用する。操作の自身の条件の後ろに 1 つの括弧の組として AND で加える。`update`・`delete` は、filter を除いた自身の条件が無ければ従来どおり例外とする。`create`・`createMany`・upsert・生の SQL・`exists()`／`inSubquery()` の副問い合わせには適用しない。
  - 従来は `find`・`findOne`・`count`・limit の無い relation の読み込みだけに適用していた。`findById`・`update`・`delete`・`updateMany` で filter の外の行を読み書きしていた利用者は、挙動が変わる。
  - MySQL の宣言 endpoint の `updateMany` を `returning` 付きで宣言し、対象のモデルが filter を持つ場合は、生成の時に誤りとする（書き込んだ行だけを正しく返せないため）。

### Removed

- 未使用の devDependencies の `terser` と、rust の workspace の未使用の依存の宣言（`serde`・`serde_json`）を削除した。

## [2.3.0] - 2026-11-17

**python / php の生成モジュールを native のコードに切り替えた。** 生成モジュールは behavior-contracts の
`python-native` / `php-native` の出力で、IR を持たず、リーフ転送を直接呼ぶ。python / php の runtime は
behavior-contracts に依存しない。behavior-contracts を 0.12.0 に更新した（5言語）。rust の MySQL の接続プールを
deadpool に替え、文ごとに加わっていた往復を無くした。あわせて、接続設定の値の扱い・MySQL の接続が切れたときの
再試行・言語間ベンチの比較の欠陥を修正した。Closes #387, #388, #389, #390, #391, #392。

### Changed

- python / php の conformance・ORM ベンチの生成モジュールを `--lang python-native` / `--lang php-native` で生成する。
  実行時に IR を解釈しない。
- python のリーフ転送は `litedbmodel_runtime.leaves` の `execute_sql` / `pluck_keys` / `group_children`、php は
  `Leaves::executeSQL` / `Leaves::pluckKeys` / `Leaves::groupChildren` になった。実行コンテキストは呼び出しを
  `with_leaf_transport(conn_or_ctx, dialect, fn)` / `Leaves::withTransport($pdoOrCtx, $dialect, $fn)` で囲んで束縛する。
  python の束縛は `ContextVar` で、並列 stage の worker にも引き継がれる。
- リーフの失敗（`SqlFailure`・`LimitExceededError`）は例外として送出し、生成モジュールが `OP_FAILED` の
  `BehaviorError` に包む（元の例外を cause / previous に保持する）。
- python のエントリは snake_case の関数名になった（引数は authored の名前のまま）。php のエントリは生成ファイルの
  `require` が返すオブジェクトの static メソッドになった。
- rust の MySQL の接続プールは、I/O エラーが起きた接続を、次に取り出すときに閉じる。
- rust の MySQL の `min_pool` は、作成時に開く接続の数と、使われていない接続を閉じるときの下限である。
  接続が切れて下限を下回ったときは、補充しない。
- rust の MySQL の接続プールは、sqlx の既定の `max_lifetime`（30分を超えた接続の入れ替え）を行わない。
  PostgreSQL の接続プールと同じである。

### Fixed

- rust の MySQL の接続プール（sqlx の `MySqlPool`）が、接続を取り出すとき・返すときに ping を送っていた。
  1文の操作が、同じ文を実行する SDK の約2倍の時間になっていた。接続プールを PostgreSQL と同じ `deadpool` に
  替え、接続を取り出すとき・返すときは何も送らない（#389）。
- 言語間ベンチの SDK のセルが、MySQL の `UPDATE … RETURNING` の lock-and-key に追随しておらず、
  `derive-ops` で停止していた（#388）。
- rust の MySQL で、トランザクションの途中で接続が切れたときに、再試行せずにエラーを返していた。sqlx の I/O
  エラー（`error communicating with database: …`）を、接続のエラーと判定していなかった（#391）。
- 接続設定のユーザー名・パスワード・DB 名に `/` `#` `?` を含むと、rust の MySQL と go の PostgreSQL で接続を
  作れなかった。`%` に続く16進2桁は、別の文字に置き換わっていた。値をエスケープせずに URL へ埋め込んで
  いたため、ユーザー名の `/` 以降が切り落とされ、別のホストに接続しようとすることもあった。rust は値を接続の
  設定に直接渡し、go は URL の各部分をエスケープする（#390）。
- 言語間ベンチの SDK のセル（5言語）が、MySQL の単独の `upsert` で、runtime が読み直しを囲む BEGIN … COMMIT を
  実行していなかった。MySQL の `upsert` の native/sdk の比が、全言語で 1.37〜2.77倍と大きく出ていた。修正後は
  0.71〜1.19倍である（#392）。

### Removed

- python / php のリーフの handler 契約（`make_handlers` / `Leaves::makeHandlers`、`{"ok"|"error"}` の戻り値）。
- python の `behavior-contracts` への依存（`pyproject.toml`）。
- php の vendored な behavior-contracts（`php/src/BehaviorContracts/`）と、その同期スクリプト
  （`scripts/vendor-behavior-contracts-php.mjs`、`npm run vendor:bc-php` / `vendor:bc-php:check`）。

## [2.2.15] - 2026-11-13

**依存とセキュリティの更新、および全言語のセキュリティ監査で確認した欠陥の修正。** MySQL の RETURNING の emulation、
MySQL の JSON の param による key の照合、SQL の断片の埋め込み、トランザクションの pin、接続エラーのあとの再試行を修正した。
API リファレンスの生成を typedoc から embedoc に移行した。
Closes #335, #343〜#384。

### Security

- `sql` タグ付きテンプレートが、JSON 由来の `{_tag:'SqlFragment'}` や `{TABLE_NAME}` の形の値を SQL として埋め込んでいた。
  `sql` が作った断片だけを断片として扱い、それ以外の値は bind する（#344）。
- SCP の makeSQL の組み立てが、実行時の `{sql, params}` の形の値を SQL として埋め込んでいた。入れ子の makeSQL は
  `nestedMakeSQL()` で印を付けたものだけを受け付ける（#345）。
- `find()` / `buildSelectSQL()` の `limit`・`offset` を、検査せずに SQL に埋め込んでいた。0 以上の整数でなければ
  `TypeError` を送出し、何も送信しない（#356）。
- Python の MySQL で `charset` にマルチバイトの文字コードを指定すると、bind した値が SQL として実行されえた。charset を
  `pymysql.connect` に渡し、`SET NAMES` を使わない（#353）。
- MySQL の RETURNING の emulation（TS・go・rust・python・php、および v1 の driver）が、書き込んでいない行を返していた。
  - 複合の衝突 key・JOIN key・PK を最初の列だけで再取得していた。全列で照合する（#358）。
  - insert-or-ignore で、書き込まなかった既存の（他のテナントの）行を返していた。素の INSERT と重複キーのエラー（1062）で
    判定し、どの分離レベルでも書き込んだ行だけを返す（#359）。
  - createMany で AUTO_INCREMENT の id の連続を仮定し、並行する他のセッションの行を返していた。最初の id から読み、
    書き込んだ行数と照合する（#360）。
  - UPDATE を書き込み後に自身の WHERE で再評価し、状態遷移の更新で空の結果を返していた。書き込み前に対象行をロックして
    key を取得する（#361）。
  - DELETE の pre-image をロックせずに無条件に返し、削除していない行を削除済みとして報告していた。ロックして読み、
    削除した行数と照合する（#362）。
  - v1 の driver の upsert が id+1 の行も返していた。v1 の driver の複製を削除し、SCP と同じ executor で実行する（#367）。
  - 複数行の VALUES の INSERT を最初の行の key だけで再取得していた（#382）。
  - バッチの再取得が key を `JSON_UNQUOTE` の文字列で比較し、BIGINT を DOUBLE で照合していた。書き込み自身が key を
    読む式（JSON_TABLE の宣言と照合の式）をそのまま使って比較する（#379、#384）。
- MySQL の JSON の param による key の照合（IN リスト・tuple IN・バッチ UPDATE の JOIN）が BIGINT / DECIMAL の key を
  DOUBLE で比較し、近い値の他のテナントの行の読み取り・更新・削除が発生していた。列の宣言型で読み、型の情報が無い場合も
  DOUBLE の比較にしない（#376、#378、#381）。2^63 以上の BigInt は JSON の数字の文字列で送信する（#383）。
- SCP の複合 PK の deleteMany が key の直積を削除し、PK の列が欠けた tuple では全テナントの行を削除していた。tuple の
  まま照合し、欠けた列があれば例外を送出する（#377）。
- v1 の updateMany の returning が、複合 key を列ごとの IN で照合し、更新していない行の PK を返していた（#375）。
- トランザクションの pin が実行コンテキストごとに分かれておらず、独立したコンテキストの文が別の DB のトランザクションで
  実行されていた（php #351、python #371）。
- go: leaf の transport が int64 の param を float64 に丸めていた（#346）。トランザクション本体の panic で BEGIN が開いた
  ままの接続を pool に戻していた（#347）。txStmtCache の map の競合でプロセスが停止していた（#348）。
- rust: PG の binder が値を切り詰め・別の型として書き込んでいた（#349）。非 ASCII の uuid の param で panic していた（#350）。
- SQL middleware の state（Logger の entries）を scope の外でプロセス全体に保持し、他のリクエストから参照できた。
  `Middleware.run` を registry の scope にした（5 言語、#364）。
- 公開する宣言範囲の下限を、既知の脆弱な版を含まないように引き上げた。npm の peer `mysql2 ^3.23.1`・`pg ^8.4.0`、
  PyPI `pymysql>=1.1.1`、crates `tokio 1.53.3`・`sqlx 0.8.1`・`tokio-postgres 0.7.18`・`chrono 0.4.20`（#365）。

### Fixed

- v1 の `execute` が副作用のある SELECT（関数の呼び出し、`COUNT(*)` を含む）を接続エラーのあとに再送し、コミット済みの
  書き込みが二重に実行されていた。reader に送ってよいか（`isReadOnlyStatement`）と再送してよいか（`isResendableStatement`）を
  分けた。FOR UPDATE / FOR SHARE / INTO を含む SELECT は writer に送る（5 言語、#366）。
- 接続エラーのあとの再試行が、接続を確認せずに本番の文を送っていた。`SELECT 1` で確認した接続でだけ文を送り、確認に
  失敗した接続は破棄して `retryLimit` まで取り直す（5 言語、#368）。PostgreSQL の backend の終了（SQLSTATE 57P01）を
  接続エラーとして扱う（#380）。
- `createDBBase` / `Base.setLimitConfig` で設定した `findHardLimit`・`hasManyHardLimit` が効いていなかった（#354）。
- SCP の経路で `DBModel.withWriter()` の中の読み取りが reader に送られていた（#355）。
- lazy relation で FK が NULL のレコードが、key が文字列 `'null'` の行に結び付いていた（#357）。
- php: `withTransaction` / `withTransactionDecided` の入れ子が外のトランザクションに合流していなかった（#352）。
- python: live driver が NUMERIC / DECIMAL を float に丸め、bytes を置換で decode していた（#363）。`transaction()` が
  本体のアプリの例外を `SqlFailure` に包み替えていた（#373）。
- rust: MySQL の DECIMAL の列を読めず、BIGINT UNSIGNED の 2^63 以上が負の値になっていた（#372）。
- `npm run verify` が起動時の自己検査で停止していた（`audit:check` を STEPS に追加、#374）。
- api-guide.md の SKIP へのリンクが切れていた（#370）。

### Changed

- API リファレンス（docs/api）を embedoc 0.14.13 の typescript datasource で生成する。typedoc・typedoc-plugin-markdown・
  typedoc.json を削除し、minimatch の audit の例外を解消した（#369、#335）。`npm run docs:watch` は削除した。
- MySQL で RETURNING を求める書き込みは、回収の文と同じトランザクション（呼び出し側のもの、無ければ開く）で実行する。
  v1 の MySQL で PK の hint の無い `DBModel.execute('INSERT … RETURNING …')` は、行を特定できないため送信前に例外を送出する。
- rust: BIGINT UNSIGNED の 2^63 以上の値は、i64 に収まらないため値を示すエラーにする。
- 依存を範囲内で最新に更新した（npm・cargo、#343）。behavior-contracts を 0.11.22 に更新した（5 言語）。

## [2.2.14] - 2026-11-07

**SCP 経路の `getCurrentConnection()` が SQL を実行しなかったのを直す。`execute()` の `RETURNING` 付きの書き込みが reader へ送られ、送り直されていたのを直す。確保済みの接続でトランザクションを開く `acquireConnection()` と `TransactionOptions.connection` を追加する。**
Closes #329, Closes #331, Closes #332。

### Added

- `DBModel.acquireConnection()` と `TransactionOptions.connection`: 確保した書き込み用の接続でトランザクションを開く（解放は確保した側。接続エラーは再試行せず、deadlock・直列化の失敗は同じ接続で再試行する）。v1 分岐・SCP 経路の両方で使える。SCP の pin は実行コンテキストごとに持つようにし、別の runtime の入れ子が互いの接続に合流しないようにした。

### Changed

- `litedbmodel/scp` の `runWithPinnedAsyncConnection(owner, pin, fn)` と `currentPinnedAsyncConnection(owner)` は、実行コンテキスト（owner）を引数に取る形になった。`PinnedTx` に外のトランザクションが開いた素の接続 `opened` が増えた。理由: pin が全 runtime で 1 つ共有されていたため、別の runtime（別の `createDBBase`）の `transaction` が外の runtime の接続に合流していた欠陥の直し。

### Fixed

- SCP 経路のトランザクションの中で `getCurrentConnection()` / `getTransactionConnection()` が返す接続の `query` が、SQL を実行せず
  空の結果を黙って返していた。トランザクションの接続（pin。本体の決着後は `TransactionClosedError`）で実行し、結果を返す。
- `execute()` の `INSERT/UPDATE/DELETE ... RETURNING` が読み取りと判定され、reader に送られ、接続エラーで送り直されていた。
  振り分けと再試行は「確かに読み取り専用の文」（`isReadOnlyStatement`）だけを読み取りとする。select・show・pragma・values・table で
  始まり `RETURNING` を含まない物が読み取り。`with`・`explain` で始まる物は insert・update・delete・merge の語を含めば書き込み
  （`EXPLAIN ANALYZE DELETE …` は文を実行する）。確かでない物は書き込みとして writer に送り、送り直さない。

## [2.2.13] - 2026-11-06

**トランザクションの接続まわりの欠陥を直す（v1 分岐と SCP 経路の両方）。**
Refs #330。

### Fixed

- 貸し出し中の pg Client が切られると 'error' を受ける所が無く、プロセスが落ちた。`'error'` を受けてログに出し、返却時に
  その接続を破棄する。SCP の pool の idle の接続の `'error'` も受ける。
- COMMIT の段の接続エラーで本体を再実行して二重に書きうる状態だった。COMMIT の段の接続エラーは再試行せずそのまま投げる。
- 本体が決着した後に、トランザクションの接続を通る問い合わせが DB へ送られた。`TransactionClosedError` にして送らない。
  返す Promise にはライブラリの側で no-op の catch を付け、`await` の付け忘れで `unhandledRejection`（プロセスの停止）にしない（失敗は logger の `error` に出す）。
- 本体が決着した時点で、待たずに走らせた問い合わせが未完了のまま COMMIT されていた。未完了が 1 件でもあれば、その問い合わせが終わるのを待って ROLLBACK し、`transaction()` を `TransactionClosedError` で失敗させる（再試行しない）。
  本体が失敗して決着した場合も、未完了があれば本体のエラーではなく `TransactionClosedError` を投げ（本体のエラーは `cause`）、
  本体のエラーが deadlock・接続エラーでも再試行しない。
- `queryTimeout` が SCP の接続に渡らず、時間切れが無かった。`DBModel` から使うとき、秒を ms にして渡す。pg は未指定・0 を
  v1 と同じ 30 秒にし、pg の Pool の `statement_timeout`（接続の起動時のパラメータ）として効かせる（1 文ごとの
  `SET`/`RESET` はしない）。v1 分岐の pg Pool にも `statement_timeout` を渡す。MySQL は未指定・0 で時間切れなし（v1 と同じ）、
  明示の値だけ `max_execution_time` にする。SCP を直接使うときの `queryTimeout` の既定は 0 のまま。自前の `PoolFactory` を
  使う場合は factory 側で `statement_timeout` を渡す。
- `DBModel` の MySQL で SCP の接続の設定に `driver` が渡らず、pg 用の文が選ばれていた。`driver` を渡す。
- SCP の BEGIN が失敗すると接続が返らなかった。
- v1 のドライバの `executeWrite` が、接続エラーで書込を送り直していた。そのまま投げる（読み取りの再試行は変えない。
  writer に回した読み取りは再試行する）。

## [2.2.12] - 2026-10-26

**writer sticky が、トランザクションの前に `await` がある関数越しのコミットで効かなかったのを直す。`execute()` の DDL・保守がリーダーへ流れていたのを直す。**
Closes #325。

### Fixed

- **writer sticky が、トランザクションを開いた関数の呼び出し元に効かないことがあった（2.2.11 で入った）。**
  トランザクションの前に `await` がある関数越しにコミットすると、同じ要求の続きの読みがリーダーへ行き、書いた直後の
  行が見えなかった。要求は `Middleware.run(fn)` の範囲で、コミット時刻はその範囲に置く。`await` の深さに関係なく、
  コミットした要求の読みは `writerStickyDuration` の間ライターへ行く。**`Middleware.run` の外ではコミット後もリーダーで
  読む。** 要求の入口を `Middleware.run` で囲む（例: Fastify の `onRequest` で `Middleware.run(done)`）。
- **reader / writer を分けると、`DBModel.execute()` の DDL・保守（VACUUM、CREATE INDEX CONCURRENTLY など）がリーダーへ
  流れて拒まれていた（#325）。** トランザクションの外では、行を返す文はリーダー、それ以外はライターで実行する（SCP 経路と
  v1 経路で同じ規則）。書き込む関数の呼び出し（`SELECT fn()`）は `transaction()` の中で呼ぶ。

## [2.2.11] - 2026-10-26

**1 プロセスで多数の要求を同時にさばくとき（Lambda Web Functions、HTTP サーバー）に、要求の間で状態が共有されていたのを直す。**
Closes #314, #315, #316, #318, #319, #320, #321, #322, #323。

### Fixed

- **writer sticky がプロセス全体で 1 つだった（#314）。** どれかの要求がコミットすると、プロセス中の全要求の読み取りが
  `writerStickyDuration` の間ライターへ寄っていた。コミットの時刻は要求（TS は非同期の連鎖、python は contextvars の
  Context、rust はスレッド）ごとに持ち、コミットした要求の読みだけが writer に行く。同時に動く他の要求は reader の
  まま。1 つの要求の中で同時に走るトランザクションも、全部終わればまとめて数える。
- **Middleware の state が要求をまたいで共有されることがあった（#314）。** `getCurrentContext()` が最初に触った非同期の
  連鎖に居座ったため、起動時（`listen` の前）に一度触ると、その後の全要求が同じインスタンスを共有していた。要求の
  境界は `Middleware.run(fn)`。要求の入口を `run` で囲む（例: Fastify の `onRequest` で `Middleware.run(done)`）。
  `run` の外では、触るたびにその場限りのインスタンスになる。
- **Middleware の `init()` が一度も呼ばれていなかった（#316）。** インスタンスを作ったときに呼ぶ。
- **SCP 経路のプールが `DBConfig.timeout` を受け取っておらず、プールが埋まると接続待ちが終わらなかった（#314）。**
  接続設定の契約に `connectTimeoutMillis`（既定 30000、`0` は上限なし）と `idleTimeoutMillis`（既定 10000）を加え、
  5 言語のプールに効かせる。`DBConfig.idleTimeoutMillis` を追加した。mysql の空き待ちにも上限を付けた。
- **[pg] 1 回しか流れない SQL も名前付き prepared statement にしていた（#314）。** `IN (${ids})` のように件数ごとに
  文が変わる SQL で、クライアントのキャッシュとサーバー側の prepared statement が増え続けていた。2 回目に来た SQL
  だけ名前を付け、名前付きの数に上限を置く。
- **[rust] PG プールが満杯のとき、接続の空き待ちが無期限に続いていた（#321）。**
- **[py] 設定から作るプールが、接続確立の上限を DB ドライバに渡していなかった（#322）。**
- **[go] 既定設定（MinPool=0）でアイドル接続を残さず、文ごとに接続し直していた（#318）。** アイドルの上限は `MaxPool`。
- **[go] keepAlive が TCP keepalive ではなく接続の寿命（10 秒ごとの作り直し）になっていた（#320）。**
- **[php] 引数なしの `PdoPoolFactory` が pg / mysql で `PgLivePdo` を見つけられず落ちていた（#319）。**
- **[go] 生成エントリを同時に呼ぶゴルーチンが、他のゴルーチンのトランザクション接続に乗っていた（#315）。**
  生成エントリが SQL を流す先がパッケージのグローバル 1 つで、`WithAmbientTransaction` はトランザクションの
  間それを差し替えていたため、同じプロセスで同時に要求をさばくと（Go の HTTP サーバーの通常の形）、他の
  ゴルーチンの読み書きがそのトランザクションの接続で走り、未コミットの行が見え、書き込みがロールバックに
  巻き込まれ、同じ接続の同時使用でプロセスが落ちることもあった。実行文脈は呼び出しの `context.Context` で
  渡る: `BindLeafTransport(execCtx, dialect)` が返す context で生成エントリを呼び（`Posts(ctx, 1)`）、
  `WithAmbientTransaction(ctx, func(txCtx context.Context) error { … })` は本体に tx 用の context を渡す。
  `UnbindLeafTransport` は無くなった。生成エントリが `context.Context` を取るのは behavior-contracts の
  go-typed-native の生成形の変更による。
- **[go] writer sticky がプロセス全体で 1 つだった（#315）。** コミットの時刻は要求単位
  （`ExecutionContext` の生成ごと）に持ち、コミットした要求の読みだけが writer に行く。
  `WriterStickyClock.Mark` / `IsSticky` は要求の `StickyScope` を取り、`Reset` は無くなった。
- **[php] 型不一致の Error Value を作るときに `Class "…\BehaviorContracts\Canonical" not found` で落ちていた（#323）。**
  float や配列・オブジェクトの値で型不一致が起きると、vendor した `Behavior.php` が呼ぶ `Canonical` が
  vendor されていなかったため、構造化された失敗（TYPE_MISMATCH 等）にならずにクラス未定義で落ちていた。

### Changed

- behavior-contracts を全言語で 0.11.20 に揃えた（npm / Go / Python / Rust / PHP vendor）。

## [2.2.10] - 2026-10-25

**relation の初回に同時アクセスすると、一括読み込みがレコードの数だけ流れていたのを直す。** Closes #311。

### Fixed

- **relation の一括読み込みが、同時アクセスで重複していた（#311）。** `find()` で読んだ複数レコードの同じ
  relation に初回を同時にアクセスすると（`Promise.all(records.map((r) => r.posts))` など）、読み込み済みか
  だけを見て判定していたため、読み込み中に来た呼び出しがそれぞれ一括読み込みを走らせ、レコードの数だけ
  （各本が全件分を読む）クエリが流れていた。読み込み中のものも共有し、同時の呼び出しは 1 本の読み込みを待つ。
  失敗した読み込みは従来どおり残さず、次のアクセスで読み直す。

## [2.2.9] - 2026-10-25

**配列列（`*Array`）を含む `createMany` が PostgreSQL で 2 行以上のとき失敗していたのを直す。** Closes #307, #308。

### Fixed

- **[pg] `@column.stringArray()` などの配列列を持つ `createMany` が、同じ列の組み合わせの行が 2 行以上あると
  `cannot extract elements from a scalar` で失敗していた（#307）。** 一括 INSERT（UNNEST）は配列列を
  直列化前の値から JSON 配列にして束ねるが、列の serializer が入力のレコードをその場で書き換えていたため、
  直列化前の値として PostgreSQL の配列リテラル文字列（`{x,y}`）を JSON 化していた。serializer は入力を
  書き換えず新しいレコードを返す。1 行の `create` / `createMany` はこの経路を通らないので影響を受けていなかった。
- **dev 依存（vitest / vite / markdown-it）の advisory で audit が赤だった（#308）。** vitest を 4.1.12 に、
  markdown-it を 14.3.3 に上げる。新しい vite は各ファイルを最寄りの `tsconfig.json` で変換するため、テスト木の
  tsconfig（旧 `tsconfig.test.json`）を `test/tsconfig.json` に移した。公開パッケージの依存は変わらない。

## [2.2.8] - 2026-10-08

**json / jsonb 列のスカラー値の読み出し、NUMERIC 列の一括書き込み、WHERE の Date のタイムゾーン依存を直す。**
Closes #298, #295, #296, #302, #294。

### Added

- **`@column.decimal()`**（NUMERIC / DECIMAL）。正確な10進文字列で読み、`numeric` として書く。

### Fixed

- **[pg] NUMERIC 列の `createMany` / `updateMany` が `column "…" is of type numeric but expression is of type
  text` で失敗していた（#295）。** NUMERIC 列は `@column.text()`（TEXT と宣言）で書かれており、一括書き込みは
  UNNEST の配列型を値の JS 型から推測して `text[]` で束ねていた。列が NUMERIC であることを宣言する
  `@column.decimal()` を追加し、一括書き込みも `numeric[]` で束ねる。litedbmodel-gen は NUMERIC / DECIMAL を
  `@column.decimal()` で生成する。
- **[pg] WHERE の `Date` がプロセスの TZ が UTC のときしか一致しなかった（#296）。** 書き込みは列の family の
  serializer（ISO 8601 UTC）で束ねるのに、条件の値は `Date` のまま driver に渡り、`::timestamp` のキャストで
  オフセットが落ちていた。条件の値（IN リスト・複合キー・サブクエリ条件・relation の `where` を含む）も
  書き込みと同じ family の serializer で束ねる。
- **PR の CI の audit が `--omit=dev` で、`release.yml`（devDeps 込み）と食い違っていた（#302）。** 緑の PR を
  マージしても publish が止まっていた。CI を release と同じ基準にした。lockfile の脆弱性（brace-expansion /
  markdown-it / source-map-js、benchmark の brace-expansion）を `npm audit fix --package-lock-only` で解消（#294）。
- **[pg][mysql][sqlite] JSON 列のスカラー値が `@column.json()` 経由の読み出しで消えていた。** DB には正しく
  書き込まれるのに、`find` で読むと `"abc"` / `42` / `true` が `null` になっていた（1.2.10・2.2.7 で実測）。
  pg（json/jsonb の OID）と mysql2（JSON の field type）は列の型で JSON 値を既に decode して渡すのに、
  `castToJson` が値の形から推測して文字列をもう一度 `JSON.parse` していた。読み出しの decode は列の型で
  一度だけ行う形にした（pg / mysql は driver が decode した値をそのまま、JSON 型の無い sqlite は保存
  テキストを一度 decode）。JSON に見える文字列（`'{"a":1}'`）も、書いた文字列のまま戻る。
- `litedbmodel/drivers` の `deserializeJson` も同じロジックの複製だったため、各 driver の `castToJson` に委譲した。

### 書き換えが必要な箇所

- NUMERIC / DECIMAL 列は `@column.decimal()` で宣言する（`@column.text()` のままでは一括書き込みが失敗する）。
- 条件の値は列の family の serializer を通る。`@column.text()` の列を `Date` やオブジェクトで絞り込んでいた
  場合は、書き込みと同じく例外になる。
- `castToJson` の戻り型は JSON 値全体（`unknown`）になった。`Record<string, unknown> | unknown[] | null`
  はスカラーを取りこぼしていた型。
- pg / MySQL で json / jsonb ではない列（TEXT など）に `@column.json()` を付けていた場合、値は保存テキスト
  （文字列）のまま返る。列を json / jsonb で宣言する。

## [2.2.7] - 2026-09-10

**標準デコレータ（TypeScript 5 既定）に対応し、列の型は `@column.*` family が唯一の権威になる。**
Closes #286, #287。**モデル定義の書き換えが必要 — 下の移行手順を参照。**

### Fixed

- **[mysql][sqlite] モデル経由の書き込みで 2^53 を超える整数が黙って丸まっていた。** 書き込みは単一
  JSON パラメータで束ねられ、その JSON 化で bc の `int`(bigint) が `Number()` に落とされていた
  （`src/scp/makesql/json-array.ts`）。実測: `9007199254740993` を書くと **DB には
  `9007199254740992` が保存される**。生 `execute` は厳密なので、モデル経由だけが壊れていた。JSON は
  任意精度の数値リテラルを許すので、桁を保ったまま出す形にした（`JSON_TABLE` / `json_each` は
  i64 の整数リテラルを厳密に読む）。
- **未宣言の整数列が relation の子行で number/文字列へ戻されていた**（`src/scp/relation.ts`）。
  1つの列の読み型を値の大きさで分岐させており、driver が揃えたものを崩していた。
- **[sqlite] `@column.text()` の宣言 `string` が破られていた。** SQLite は動的型付けで `NUMERIC` 列に
  JS number を返すため、宣言と実値が方言単位でズレていた。family が保証する。

- **標準デコレータでモデル定義が実行時に落ちていた（#287）** — `registerColumn` が legacy デコレータの
  signature（`target.constructor`）を前提にしており、TC39 標準デコレータでは `target` が `undefined` の
  ため `TypeError: Cannot read properties of undefined (reading 'constructor')` で import 時に落ちた。
  標準デコレータは TypeScript 5 の既定で、esbuild / tsx / vite / Next.js が出す形。
  `registerColumn` / `registerRelation` / `applyModelDecorator` の3入口が両プロトコルを受けるようにし、
  プロトコルは「どのメタデータ袋を渡すか」だけを決める。
- **宣言した型と `find()` が返す値の型が一致していなかった（#286）** — 7列中5列がズレていた（実機
  PostgreSQL で再現・確認）。原因は2つ。
  - `@column.datetime()` / `.date()` / `.bigint()` は #9 の read 契約（2.1.0 で出荷）で**文字列**を返すように
    なっていたが、README・`.d.ts` の例・litedbmodel-gen の生成物はいずれも `Date` / `bigint` を宣言した
    ままだった。宣言側を実際の戻り値に合わせた。
  - 無印 `@column()` の型推論は `design:type`（= `emitDecoratorMetadata`）に依存していた。**esbuild は
    このメタデータを実装していない**ため、tsx / vite / vitest 経由では推論が黙って効かず、キャストの
    無い列として登録され、生の driver 値（`integer` → `bigint`、`numeric` → `string`）がそのまま返って
    いた。`tsconfig` に `emitDecoratorMetadata: true` と書いても効かないので、利用側の設定では直せない。
- **共通ベースを継承した兄弟モデルが互いの列を持っていた** — `Reflect.getMetadata` は prototype chain を
  辿るため、サブクラスが**継承した列 Map をそのまま破壊的に更新**していた。`A` が `b_only` を、`B` が
  `a_only` を持つ状態になり、SELECT する列とキャストが壊れる。継承時にコピーするようにした。
- **[litedbmodel-gen] 主キー列が family を失っていた** — 生成器は主キーに限り型マッピングを捨てて
  `@column({ primaryKey: true })` を出しており、型の宣言が完全に消えていた。

### Changed

- **整数は幅を問わず JS `bigint` で読み戻る — behavior-contracts の `int` に統一。** bc の値モデルは
  整数型を1つしか持たない（`int` = TS 平面では JS bigint、checked i64。`ts/src/canonical.ts` /
  `ts/src/behavior.ts`）。driver は既にそれを返すよう設定されており（`configurePgDeboxTypeParsers` /
  `mysqlDeboxPoolOptions` / better-sqlite3 `safeIntegers`）、`sqlTypeToBcScalar` も `INTEGER`/`BIGINT` を
  `int` と宣言していたのに、**materializer だけが int32→`number` / int64→**文字列** に割り戻していた**。
  `MaterializeClass` の `int32`/`int64` を1つの `int` に畳み、`@column.bigint()` の宣言型を `bigint` に戻した。
  `JSON.stringify` は bigint を受け付けないので、境界で変換する（README に例）。


- **`emitDecoratorMetadata` は不要になった**（有効でも無害・参照しない）。`experimentalDecorators` も
  任意。同じモデルソースが tsc / esbuild / tsx / vite のどれでも同じモデルを登録する。
- **`@column.text()` を追加** — 唯一欠けていた明示 family（文字列列は無印 `@column()` でしか書けなかった）。
- **`@column.passthrough()` を追加** — キャストが存在しない列（`BYTEA` / `BLOB` / 未知の型）の明示宣言。
- **全 family が `ColumnOptions` を受け取る** — `@column.number({ primaryKey: true })` のように、無印
  `@column()` が受けていた引数をそのまま渡せる。
- **標準デコレータでは `@column.*` が宣言フィールドの型を検査する** — `@column.datetime() x?: Date` が
  コンパイルエラーになる（legacy デコレータは型情報を渡さないため検査できない）。
- **`WriteValue<V>` を追加** — read が文字列の列も、write では `Date` / `bigint` を受ける（方言ごとの
  日時整形はライブラリの仕事であって呼び出し側の仕事ではない）。

### 書き換えが必要なモデル定義

仕様は変わっていない。**欠陥に依存していた書き方**が、仕様どおりに動かないと分かった箇所であり、
`@column.datetime()` などの**戻り値の挙動は 2.1.0 から一切変わっていない**（変わったのは、実装と食い違って
いた宣言と README の側）。

- **無印 `@column()` は列を宣言しない。** 列は family で型を宣言する。
  - 無印が **`docs/architecture.md` §4.1 の規律「型が曖昧/未指定なら error（no-assume・no-fallback）」に
    反していた**のがこの変更の根拠。型を述べていない列を error にせず素通りさせ、`emitDecoratorMetadata`
    が無い環境（esbuild = tsx / vite / vitest）では黙って型無しの列になっていた。
  - なお §4.1 が SoT と呼んでいるのは `schema.sql` の SQL 型であって「family」ではない。デコレータ経路に
    ついては `src/decorators.ts` の #9 契約が「The v1 decorator IS the static type source」と述べており、
    **その「source」を family だけに限定したのは本リリースで導入した規則**（従来はそこに `design:type`
    推論が含まれていた）。
  - 書き換え先はエラーメッセージにも出る:

  | 旧 | 新 |
  |---|---|
  | `@column() name?: string` | `@column.text() name?: string` |
  | `@column() count?: number` | `@column.number() count?: number` |
  | `@column() flag?: boolean` | `@column.boolean() flag?: boolean` |
  | `@column() at?: Date` | `@column.datetime() at?: string` |
  | `@column() big?: bigint` | `@column.bigint() big?: string` |
  | `@column({ primaryKey: true }) id?: number` | `@column.number({ primaryKey: true }) id?: number` |

  litedbmodel-gen を使っているなら `npx embedoc build` で生成区間はそのまま置き換わる。
- **`@column.datetime()` / `.date()` / `.bigint()` の宣言型が `string` になる。** 実行時の値は 2.1.0 から
  文字列で、**型注釈の側が間違っていた**。`Date` が要るなら `new Date(row.created_at)`。PostgreSQL の
  `timestamptz` は `2026-11-01 10:00:00+00`（`T` は無い）で返り、`new Date()` はその形をそのまま解釈する。
- **標準デコレータで relation を書くときだけ `declare` が使えない**（TypeScript が `TS1206` で拒否する）。
  `posts!: Promise<Post[]>` と書く。legacy デコレータは従来どおり `declare` で、変更は無い。

### 記録されていなかったこと

- **`@column.datetime()` / `.bigint()` の戻り値が `Date` / `bigint` から文字列に変わったのは 2.1.0 で、
  CHANGELOG に項目が無い。** 2.0.0 は `castToDatetime` が `Date` を、`bigint` family が `BigInt` を返して
  いた（`git show v2.0.0:src/TypeCast.ts` / `:src/decorators.ts`）。#9 の裁定（2026-07-15）を実装した
  `b13842e` を最初に含むタグが `v2.1.0`。**値の挙動が変わったリリースが無告知で出た**ことが、宣言と
  README が実装から取り残された起点であり、本リリースが直している drift の発生源。

## [2.2.6] - 2026-08-06

**依存の脆弱性を塞ぐ。出荷コードの変更は無い。**

### Fixed

- **`overrides` の完全固定ピンが `npm audit remediate` を恒久的に赤にしていた（#269）** — ピンは
  「安全な最低バージョン」の意図で入れられたが、キャレットが無いため天井として働き、
  `brace-expansion@5.0.8` に GHSA-rgw5-rvv9-x895 (high) が出た時点で修正版 5.0.9 へ上げられなくなった。
  workflow は `package.json` の変更を拒否する設計なので、この形のピンがある限り自力で緑にできない。
  キャレット範囲へ戻し、`brace-expansion` の床は脆弱版 5.0.8 ではなく修正版 5.0.9 にした。
  再現バージョンの固定は lockfile が担う。
- **`benchmark/package-lock.json` に high 8 / moderate 2 が残っていた（#273）** — `conformance.yml` は
  `benchmark` で `npm ci` を実行するが `npm audit` を走らせるステップが無く、両 audit ゲートは
  リポジトリ直下の lockfile しか読まない。**インストールはするが監査はしない**状態だった。
  `drizzle-orm` を 0.45.2、`kysely` を 0.29.4 へ上げて解消（どちらも修正版が宣言レンジの外にあり
  lockfile だけでは届かない）。ベンチ実測値は再計測していないので `benchmark-results.csv` は据え置き。

## [2.2.5] - 2026-08-01

**Go モジュールが v2 系で初めて `go get` 可能になる。** Closes #265。

### Fixed

- **[go] モジュールパスが `/v2` で終わっておらず、v2 のタグを1つも解決できなかった（#265）** — Go は
  major 2 以上でモジュールパスが `/vN` で終わることを要求する。`go/go.mod` は
  `github.com/foo-ogawa/litedbmodel/go` を宣言したままタグだけ v2 だったため、proxy は
  `invalid version: module contains a go.mod file, so module path must match major version` を返し、
  **v2.0.0 / v2.2.0 / v2.2.3 / v2.2.4 のすべてが 404**、`@v/list` も空だった。
  5リリース連続で、誰も取得できない Go ターゲットを宣伝していたことになる。

### Changed

- **[breaking][go] import パスが `github.com/foo-ogawa/litedbmodel/go/v2` になる。**
  実害は無い — 旧パスは v2 のどのバージョンでも解決できなかったので、壊れる利用者が存在しない。
- モジュールパスを生成器が `go/go.mod` から読むようになった（`benchmark/crosslang/gen-native.sh` /
  `conformance/gen-livedb.ts`）。同じ値が3箇所にリテラルで書かれていたのが食い違いの原因だったので、
  次のメジャー更新は1行で済む。

### Added

- **`release.yml` がタグを push したあと proxy.golang.org に解決可否を問い合わせ、解決できなければ
  リリースを落とす。** これが無かったことが5回見逃した理由 — Go だけアップロード step が無いので
  **赤を出す場所が存在せず**、CI の go テストはリポジトリ内で動くのでモジュールパスを解決しない。
- `npm run verify` が python/php の native suite が import する ORM-bench seed fixture を emit する
  （CI は専用 step で実行している・#185）。新規 worktree で環境未整備をテスト失敗として報告していた。

## [2.2.4] - 2026-08-01

ベンチ再計測（#232 / #233 / #234 / #172）の過程で露出した欠陥をまとめて修正。出荷物に影響する実バグ4件を含む。
公表ベンチ（`benchmark/CROSS-LANG.md` / `docs/`）は全3方言・5言語で再計測した値に更新。
Closes #138, #249, #252, #254, #255, #256, #257, #258, #259, #260, #261, #262, #264。

### Fixed

- **[go] grouping キーが 2^63 の float と `MaxInt64` を同一バケットに入れる（#262）** — 整数値 float を
  整数キーへ畳む判定を `f == float64(int64(f))` の round-trip で書いており、`int64(f)` の範囲外変換が
  Go では実装定義。**arm64 は `MaxInt64` に飽和**し、`float64(MaxInt64)` が 2^63 に丸まるため一致してしまう
  （x86-64 は `MinInt64` になるので一致しない）。relation の子が 2^63 のキーで来ると `MaxInt64` の親にぶら下がっていた。
  rust / php と同じ明示的な範囲テストへ統一。**CI は x86-64 なので検出できず、2.2.3 まで出荷されていた。**
- **[php] native ランタイムに prepared statement キャッシュが無い（#257）** — 4 つの seam すべてが毎回
  `prepare()` を発行しており、PDO の `prepare` は PostgreSQL / MySQL で**サーバ往復1回**。`PdoDriver` が所有する
  単一の `PreparedStatements` に集約（`beginTx()` は tx ごとに新ハンドルを返すので tx 側に置くと機能しない）。
  `LiveDb.php` の mysql RETURNING 再 SELECT も statement ごとに1回だけ prepare するように。
  native÷sdk 比が **PostgreSQL 17/19 op・MySQL 17/19 op** で改善（pg `updateMany` 10.98× → 1.25×）。
- **[php] `SplObjectStorage::contains()` / `attach()` が PHP 8.5 で deprecated（#260）** — PHP 9 でエラー化する。
  `offsetExists()` / `offsetSet()`（同一操作の別名）へ。
- **[tooling] `devEngines` がリポジトリ全体を起動不能にしていた（#253）** — npm は `devEngines` を
  install だけでなく `npm run` / `npx` にも適用するため、拒否範囲に入れた npm 11.6.2（このリポジトリが要求する
  Node 24.13 の同梱版）ではすべてのゲートが起動しなかった。判定は既存の `deps:installed` 1 本へ戻した。
- **[ci] `docs-drift` が構造的に充足不能（#264）** — typedoc の source link が git remote と HEAD SHA に依存し、
  ローカル（SSH ホストエイリアス）と CI（`https://`）で必ず異なり、かつ CI 出力は SHA を埋め込むので次のコミットで
  陳腐化していた。`sourceLinkTemplate` と `gitRevision` を pin。
- **[gate][rust] run gate が live-DB でない integration テストを live と誤分類（#261）** — Rust では
  `tests/*.rs` が別ターゲットなのに live 判定をディレクトリ単位で行っていた。

### Removed

- **gate-first トランザクション解釈（#256）** — `GateRule` / `gateShortCircuit` / `ShortCircuitReason` /
  `TransactionResult.shortCircuit` / `TransactionPlan.onIdempotentHit` / `IdempotentHitPolicy`。
  5 言語のどこからも到達せず、「未知の gate は fail-closed」という安全側の主張が一度も実行されていなかった。
  `writeouttype` が全言語の write out 型へ注いでいた `shortCircuit` フィールドも除去。
  **公開型 `GateRule` / `IdempotentHitPolicy` / `ShortCircuitReason` の re-export がなくなる**が、
  これらを生成できる経路は存在しなかった。

### Changed

- **[perf][rust] SQLite seam が prepared statement を再利用（#138）** — 容量 128。sqlite の中央値で
  `findUnique` −67% / `upsert` −55% / `update` −50% / `nestedFindUnique` −47% / `delete` −47%。
  `findFirst`（唯一の `LIKE ?` op）だけ 2µs 遅くなる — SQLite の LIKE 最適化がバインド値依存の plan を持つため。
  実測表と機構は `SQLITE_STATEMENT_CACHE_CAPACITY` の docstring に記載。
- **[perf][rust] relation の親行を move（#138）** — 各レベルで行もセルも複製しない。
- 内部述語 `isBatchPlan` を 1 箇所へ統合（#259）。

### Added

- **`npm run verify`** — CI がゲートする 27 ステップを 1 コマンドで実行。一覧が CI の呼ぶ npm script を
  網羅していることを集合差で自己検査し、非 arm64 ツールチェーンを拒否する（CI は x86-64、これが arm64 側。
  #262 はその分担が必要である実証）。
- `run-cells.sh` が pinned node のネイティブモジュール load 可否を検査（#252）。
- ORM-bench セルの `LM_CPUPROFILE` / `LM_ONLY_OP`（go / rust）。

## [2.2.2] - 2026-07-29

typed-native（go/rust）が **SKIP 動的 WHERE** と **relation runaway cap** を codegen できるようになり、
cross-language livedb conformance が **4 言語（py/php/go/rust）** に復帰。`behavior-contracts` を **0.11.18**
（typed-native opt-value lowering）へ。外向き ORM API・挙動は不変（TS consumer への影響なし）。Closes #163, #191。

### Changed

- **behavior-contracts 0.11.18**: typed-native が `opt<T>` port へ非 null / nullable 値を lower 可能に
  （`optSome` / `optMapWireBox`）。これにより SKIP / guard の制御ポートを **optional な具体 struct**
  （`whereDynamic?: DynamicWherePlan | null`, `guard?: CapGuard | null`）で go/rust typed-native codegen
  （§2: bounded read / write は port 省略＝native-clean、SKIP read だけ plan、guarded child だけ cap）。
  断片は §2 の `{skipped, sql, params}` 固定 struct（cond-to-null variant を廃止）。
- **ランタイム leaf（go/rust/py/php）**: `assembleDynamicWhere`（skipped 断片を落とし、WHERE を最初の
  tail keyword の前に splice、WHERE params を base params の前に bind）+ single optional guard。4 言語 byte-parity。

### Fixed

- **go/rust livedb conformance runner を復活**（#163 で削除放置されていた）。`conformance:livedb:docker` が
  実 PostgreSQL + MySQL で 4/4 green（各 52 ベクタ、#130 の RETURNING ベクタ含む）。
- **go PG TIMESTAMP**（#195）: 列スキャン SSoT `scanValue` に `time.Time` ケースが無く pgx の TIMESTAMP が
  Go 既定表記になっていたのを canonical `%Y-%m-%d %H:%M:%S`（rust と一致）に。go leg が未実行で見逃していた。

Follow-ups: #192（§2: 境界のある述語を静的 SQL へ焼く native-clean 精緻化）, #193（executeSQL 位置固定引数 →
options / mode 構造化 + dead `bigint` port 削除）。

## [2.2.0] - 2026-07-28

**初の安定版 v2。** 2.0.x / 2.1.0 の alpha 線を安定版へ昇格し、npm `latest` を v2 に切り替える
（v1.2.10 は published のまま `latest` から外れる）。5 言語 conformance + live-DB 検証は緑。

### Added

- **宣言主キー + RETURNING write**（#130）: モデルが主キーを宣言し、RETURNING write が書き込んだ行を
  取り戻す。MySQL でも RETURNING 相当を返す（RETURNING-strip + 協調 SELECT）。
- **バッチ write の RETURNING**（#166, #167）: バッチ write が RETURNING を宣言し、各 write は行を
  キー順に整列して返す。
- **per-transaction writer override**（#134）: `TransactionOptions` でトランザクション単位に
  writer-after-tx を上書き可能。

### Changed (BREAKING)

- **bc 0.11.16 追従**（`feat(bc)!` 0.11.9〜）: wire が数値をネイティブに運び、クローンしない。IR/wire の
  境界型が変わるため、旧生成物は再生成が必要。
- **複合キー述語 = IN-subquery**（`perf(scp)!` #174）: SQLite でも相関 EXISTS ではなく IN-subquery に統一。

### Fixed

- 遅延 relation 読みで整数が 2^53 を超えると暗黙に丸められていた（#173）。INTEGER 列は
  PostgreSQL / MySQL で bc の int モデル（BigInt）として読み戻す。
- relation キー同一性の 5 つの不整合（BigInt キーが throw する等）を修正。
- bc int（BigInt）write パラメータは raw ノードではなく bc の `{int:"…"}` リテラルで渡す。
- `closeAllPools()` が SCP 経路の開いたプールを閉じず、consumer プロセスが終了できなかった。
- codegen 経路で relation の hardLimit を強制（#160）。
- 複合キー relation バッチが PostgreSQL でも 1 個のキー・タプル param をバインドする（#159）。
- プール接続の SQL がロガーに届く（全 3 ドライバ）。

### Performance

- relation grouping を、言語が許す各セルでキー化（#138）。

## [2.0.0] - 2026-07-10

**BREAKING — v2.0 系リリース。** litedbmodel は「独自 ORM」から
**behavior-contracts の汎用 SCP レイヤを consume する SQL バックエンド consumer** へ再構成された
（graphddb=DynamoDB backend と対）。公開境界は CQRS（Query/Command）契約で、TS / Python / Rust /
Go / PHP の薄い runtime が **同一 IR から同一 SQL・同一結果**を出す（5 言語 conformance）。

v1.x はメンテナンスブランチ `v1.x` で保全（別トラック）。移行は下の "Migration: v1 → v2" を参照。

### Added

- **SCP IR レイヤ**（`litedbmodel/scp`）: Authoring Parse → 内部 IR → Backend Compile（IR→dialect
  SQL）→ 薄い Runtime。コンパイル経路は1本、実行モードが3つ（TS 直接 eager / SCP 宣言ブロックの
  事前コンパイル / 多言語 runtime での実行）。
- **全 CRUD × 全方言**: Select / Insert / Update / Delete × PostgreSQL / MySQL / SQLite。
- **write-time relations + tx DAG**: 複合 write（複数 base write / nested write）を 1 トランザクション
  へ導出。各 write は名前を持ち、後続 write は先行 write の RETURNING 行を `$.ref.<name>.<field>` で
  参照する。データ依存グラフ + gate-first 制約をトポロジカルソートし、byte-identical な SQL 列を生成。
  依存サイクル / 宙ぶらりんの `$.ref` / RETURNING 欠落は loud-reject（暗黙フォールバック無し）。
- **5 言語 runtime**: Python (`litedbmodel-runtime` / PyPI)、Rust (`litedbmodel_runtime` / crates.io)、
  Go (`github.com/foo-ogawa/litedbmodel/go`、VCS タグ `go/vX.Y.Z`)、PHP (`litedbmodel/runtime` /
  Packagist)。いずれも Expression-IR 評価を behavior-contracts へ委譲。
- **モノレポ統合**: `src/`(TS SSoT) + `python/ go/ php/ rust/` を同居。単一 `conformance/` +
  単一 CI + 単一 `sync-versions.mjs`（package.json = version SSoT）。
- **codegen**: bc 共有ジェネレータに SQL catalog を供給して各言語コードを生成。
- **live-DB conformance**: 実 PostgreSQL + MySQL に対する 4 言語 runtime の live-DB 検証。

### Changed (BREAKING)

- **結果オブジェクト: DBModel インスタンス → typed-object。** クエリ結果は own props が
  データのみの typed-object になった。インスタンスメソッドは持たない。ドメインメソッドが必要なら
  `hydrate: (raw) => new Domain(raw)` で回復する（破壊度: 中〜大）。
- **カラム順の正規化**: 生成 SQL のカラム列は決定的な**アルファベット順（canonical order）**に固定
  （多言語 byte 一致のため）。SQL テキストに依存したスナップショットは影響を受ける。
- **単一コンパイル経路**: 公開 API 呼び出しも SCP 宣言も同一の Authoring Parse → 内部 IR を通る
  （別解釈系を持たない）。実行時文字列組み立ての内部経路は IR 経由に置き換わった。
- **`sql` / dbDynamic / dbRaw**: 実行時文字列から Dynamic Slot 語彙（lower 可能サブセット）へ。
- **完全動的 Raw SQL**: `execute` / `query` は「契約付き Raw SQL」（方言別 SQL 同梱・IR 不透明）に隔離。

### Preserved (v1 parity)

- CRUD + condition タプル + SKIP はほぼ不変（内部が IR 経路になっただけ）。
- `await post.author`（lazy relation）は getter として残置（事前コンパイル relation op 起動）。
- Middleware / TypeCast は Runtime 関心事として存続。

### Migration: v1 → v2

詳細は仕様書 [`docs/architecture.md`](docs/architecture.md)
§12（TS 公開 API の v1 → v2 移行）を参照。要点:

1. **結果はインスタンスではない。** `row instanceof MyModel` は成立しない。`row.someMethod()` は
   `TypeError`。ドメインメソッドは `model({ ..., hydrate: (raw) => new MyDomain(raw) })` で復元し、
   `hydrate` した戻り値に対して呼ぶ。own props はデータのみなので `{ ...row }` / `JSON` は安全。
2. **カラム順に依存しない。** SQL 文字列の完全一致を検証しているテストは、v2 の canonical
   アルファベット順に合わせて再スナップショットする。
3. **動的 SQL の見直し。** ランタイム文字列を組み立てていた箇所は Dynamic Slot 語彙へ移す。lower
   できない完全動的 SQL は契約付き Raw SQL（`execute`/`query`、方言別 SQL 同梱）へ隔離する。
4. **多言語で使う場合**は publish された §8 bundle を各言語 runtime（PyPI/crates.io/Go/Packagist）
   から呼ぶ。同一 IR → 同一 SQL・同一結果（conformance で保証）。
5. **v1 のまま留まる場合**は `v1.x` メンテナンスブランチを使う（`litedbmodel@^1`）。

[2.0.0]: https://github.com/foo-ogawa/litedbmodel/releases/tag/v2.0.0
