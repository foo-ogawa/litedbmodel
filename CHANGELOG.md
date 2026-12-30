# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

- 対応言語を TypeScript・Go・Rust、対応 DB を PostgreSQL・SQLite に限定しました。 以前の runtime 向けに生成したコードは再生成が必要です。
- PostgreSQL で `closeAllPools()` の後に利用者の pool を使い続けると、別の SQL に同じ prepared statement 名を割り当てて実行に失敗する不具合を修正しました。

## [2.4.1] - 2026-12-31

**型の違う値を渡している所は、SQL を送る前に失敗する。上げる前に、次の書き方が在るかを確かめる。** 前は、値を黙って別の型に直していた。DB と書き方によっては、違う行を読み・書き替え・削除していた。

この版の後、Go の新しい版と、PHP の版（今までの版を含む）は、社外からは取得できなくなります。npm・PyPI・crates.io の版は、今までどおり取得できます。

### 更新の前に確認する変更

TypeScript（`DBModel` と、生成したコードのもとになるメソッド）:

| 前に書けた形 | 直し方 |
|---|---|
| 文字の列（`text()`・`uuid()`）に、数・`bigint`・真偽値を渡す | `String(n)` で文字にして渡す |
| 整数・小数・真偽値の列（`bigint()`・`float()`・`boolean()`）に、文字を渡す（`[User.id, '7']`） | 数・`bigint`・真偽値にして渡す |
| `bigint()`・`float()`・`decimal()` の列に、真偽値を渡す | 数（`flag ? 1 : 0`。`decimal()` は `'1'` か `1n`）にして渡す |
| `boolean()` の列に、`1`・`0` を渡す | `true`・`false` を渡す |
| `bigint()` の列に小数か 2^53 を超える `number` を、`float()` の列に `bigint` を渡す | `bigint` の列には `bigint`、`float()` の列には `number` を渡す |
| `decimal()` の列に `number` か、数でない文字を渡す | 数を書いた文字（`'1.5'`）か `bigint` を渡す |
| `date()` の列に `Date` を渡す | `formatLocalDate(d)` か `formatUTCDate(d)` を渡す |
| `datetime()`・`date()` の列に、数を渡す | `Date`（`datetime()` だけ）か、日時の文字を渡す |
| `passthrough()` の列に、数・真偽値・`Date`・オブジェクト・一覧を渡す | 文字かバイト列で渡す。JSON の列は `json()` と宣言する |
| `json()` の列に、`Date` かバイト列をそのまま書く | `Date` は `toISOString()` の文字、バイト列は base64 などの文字にして渡す（文書の中の `Date` は、これまでどおり日時の文字になる） |
| 配列の列に、要素の型の違う一覧を書く（`intArray()` に `['1']`、`stringArray()` に `[1]`） | 要素を、宣言した型にして渡す |
| 無効な `Date`（`new Date(NaN)`）を渡す | 渡す前に確かめる（前は、MySQL で `NULL` を書く場合があった） |
| `json()` の列を、`=`・一覧・範囲・`updateMany` と `findById` の鍵で比べる | 文書の中の値で比べる（MySQL は `["doc->>'$.a' = ?", value]`、PostgreSQL は `["doc->>'a' = ?", value]`） |
| `json()` の列を、関連の鍵にする（生成したコードと `inSubquery`・`parentRef` も）。2.3.17 では、MySQL の `JSON` の列に文字が入った鍵と、PostgreSQL の `TEXT` の列を `json()` と宣言した鍵の関連が、`DBModel` で読めた | `VARCHAR`・`TEXT` の列は `text()` と宣言する。`JSON`・`JSONB` の列は、鍵の値を別の列（`VARCHAR` など）に持つ |
| 配列の列（`stringArray()` など）を、MySQL・SQLite で比べる。`updateMany` の鍵にする | 比べる値を、別の列に持つ |
| 宣言の違う 2 列（`text()` と `bigint()` など）を、関連・`inSubquery`・`parentRef` で結ぶ | 2 列の宣言をそろえる |
| `boolean()` の列を大小で、`text()` でない列を `LIKE` で比べる | 式で書く（`['CAST(n AS CHAR) LIKE ?', '7%']`） |

- 値を別の型として比べる時は、`dbCast(value, 型)` を使う。
- 式と比べる値（`COUNT(*) > ?`・`TRIM(code) = ?` など）と、`execute()`・`query()` に渡す値の型は確かめない。型は、書く人が決める。MySQL では、文字の式に数を渡すと数として比べるので、文字で渡す（[docs/usage.md](docs/usage.md)）。
- `@behavior` のメソッドの引数の型が列に合わない時は、生成が失敗する。文は、列の名前・宣言・引数の型を示す。
- 5 言語（MySQL・SQLite。再生成後）: 生成したコードの `decimal()` の列に、数でない文字を渡すと失敗する。
- 列が取る値の一覧は、[docs/usage.md](docs/usage.md) に在る。

### 修正

- MySQL・SQLite: 型の違う値を渡した時に、名指していない行に当たる場合があった（文字の列に数、`bigint()`・`decimal()` の列に数と文字を混ぜた一覧・範囲・`updateMany()` の鍵、`json()` の列の比べなど）。どれも、SQL を送る前の失敗になる。
- Python: SQL が失敗した時も、カーソルを閉じるようにした（#453）。

### 文書

- `docs/BENCHMARK.md` の版は、測った版を示すようにした（これまでは、測り直していなくても、公開する版の番号に替わっていた。#462）。

## [2.4.0] - 2026-12-30

**`bc generate` の生成物を使用している場合は、更新後に再生成が必要。Python・PHP では、行の読み方と引数の渡し方が替わる。**

### 更新の前に確認する変更

- 5 言語: 関連の鍵が文字（PostgreSQL 以外の UUID を含む）の時、DB は同じと見るが書き方の違う鍵（MySQL の既定の照合順序での大文字と小文字、PostgreSQL の桁数の違う `CHAR` など）で結ばれる行が在る時だけ、関連の SQL が 1 本増える。`belongsTo` では、`NULL` でない参照に相手の行が無い時も増える。ほかの読みは、これまでどおり 1 本。
  親の鍵に `ab` と `AB` のように DB が同じと見る値が一緒に在る `hasMany`・`hasOne` では、書き方の違う親に行が付かない場合がある（書いたままの鍵が合う親には、いつも付く。一緒に読む行に、どの親とも書き方の合わない鍵が在る時は、全部の親に付く）。親の鍵の列に `UNIQUE` を付けると起きない。
- TypeScript（MySQL）: `JSON` の列（`@column.json()`）を関連（`hasMany`・`belongsTo` など）の鍵にすると、配列の値の行が在る時、読みが失敗する（`a list is no value of a column`）。2.3 系では、値によって子が付く場合と付かない場合が在った。鍵には、値を 1 つだけ持つ型の列を使う。
- Go（MySQL）: `sql.Open("mysql", dsn)` で開いた `*sql.DB` を渡している所は、`OpenMysql(dsn)` か `DBModel` の `SetConfig` に替える。1 つの要求は 1 本の接続を使い続けるようになり、`sql.Open` で開いた DB では、準備した文を要求をまたいで使い回せない。トランザクションの外の読みが、2.3 までより遅くなる。`OpenMysql` の DSN は同じ書き方で、替えれば 2.3 までと同じ往復の数になる。トランザクションの中は替わらない。
- Go: `OpenSqlite` と `SetConfig` で開いた SQLite の接続に、`modernc.org/sqlite` の `Limit` は使えない（失敗を返す）。使う時は、`sql.Open("sqlite", …)` で開いた `*sql.DB` を渡す。`Backup`・`Serialize`・フックの登録などは、これまでどおり `(*sql.Conn).Raw` から使える。
- Python・PHP・Rust: 列・関連・モデルの名前が、生成先の言語の予約語や標準の型と同じ時は、生成したコードの名前だけを替える。SQL の列名と、DB に保存する JSON の鍵は、宣言のまま。違う宣言が、言語の中で同じ名前になる時は、生成が両方の名前を示して失敗する。
  Python は後ろに `_` を付ける（列 `class`。前: `row["class"]`、後: `row.class_`。宣言に `class_` も在れば、そちらは `class__`）。PHP は `this` だけで、`$row->this_`。
  モデルの名前は、Rust の `Option`・`Result`・`Vec` などが `p_Option` の形、PHP の `List`・`Enum` などが `BC_List` の形になる。行をそのまま JSON にする時の鍵も、替えた後の名前になる（Python の `dataclasses.asdict()` では、列 `class` は `{"class_": …}`。PHP の `json_encode()` では、列 `class` は `{"class": …}` のままで、列 `this` は `{"this_": …}`）。
- Go（PostgreSQL）: `REAL` に入らない数（約 ±3.4e38 を超える数と 0 に丸まる小さい数）の書き込みと条件は、失敗になる。これまでは無限大や 0 を保存し、`=` の条件は無限大の行に当たった。`<`・`>` の条件に渡した場合も失敗になる（上限の目印に大きな数を渡している時は、`REAL` の範囲の数にするか、`?::float8` を使う）。
- TypeScript: SQLite のファイルの接続は、`idleTimeoutMillis` を指定していると、要求もトランザクションも使わない時間がそれを超えた時に閉じ、次の文で開き直す（これまでは閉じなかった。接続の `ATTACH`・`PRAGMA`・一時テーブルは引き継がない）。指定しない場合と `:memory:` は今までと同じ。
- TypeScript: PostgreSQL・SQLite の設定に `mysql2` を書くと、`setConfig`・`createDBBase` などで失敗する（これまでは黙って無視した）。`mysql2` は MySQL の設定にだけ書く。ほかの 4 言語は、同じ指定を以前から失敗にする。
- Go・Python・Rust: SQLite の `queryTimeout` を指定すると、超える文は失敗する（これまでは無視した）。TypeScript・PHP は、SQLite のドライバーに文を止める口が無いので、指定すると警告を出す。Go の SQLite の読みは、最初の行より後は行の間で確かめるので、次の行が出るまでの長い走査は止まらない（集計と並べ替えは最初の行の前に処理するので止まる）。
- TypeScript: `datetimeArray()` の列は、1 値の `datetime()` の列と同じ文字を要素ごとに返す（2.3 系までは UTC の形に直していた）。例（Asia/Tokyo）: `timestamp[]` の `2026-06-01 04:30:00` は、`2026-05-31T19:30:00.000Z` でなく `2026-06-01 04:30:00`。`timestamptz[]` は、`+09` の付く形になる。同じプロセスで `pg` を直接使うコードでも、日付・日時の配列は文字列の配列になる。 `find()` は、時刻でない要素が在ると失敗する（これまでは `null` を返していた）。
- TypeScript: `intArray()` の列に、安全な整数の範囲（±9007199254740991）を超える要素が在る時は、読みが失敗する（2.3 系までは、近い数に丸めて返していた）。
- TypeScript: `intArray()`・`stringArray()` の列に `NULL` の要素が在る時は、`find()` も生成した関数と同じく失敗する（これまで `find()` は、`intArray()` は `0`、`stringArray()` は文字の `"null"` を返していた）。`intArray()` は整数でない要素（文字・小数・真偽値）も、`stringArray()` はオブジェクトと一覧の要素も、`find()` で失敗する。壊れた JSON も失敗する（これまでは空の一覧）。PostgreSQL の `enum[]` のように配列の文字で届く列も、`NULL` の要素は `text[]` と同じく扱う（これまでは文字の `"NULL"`。引用付きの `"NULL"` は文字のまま）。
- 5 言語: `transaction()` の関数の中で、自身で書いた `COMMIT`・`ROLLBACK` を実行した後の書き込みは、`WriteOutsideTransactionError` の失敗にするようにした（Go・Rust は種類が `write_outside_transaction` の `SqlFailure`。読みは実行する）。
  続ける書き込みは、新しい `transaction()` の中で実行する。関数の中で保存が済んだ後（MySQL の `CREATE TABLE` などの、実行の前に保存する文を含む）は、失敗しても関数を実行し直さない。
- 5 言語: `findById` は、渡した指定の全部を、`find` と同じ形で使うようにした（`limit`・`offset`・`join`・`joinParams`・`group`・`append`・`tableName`・`cte`・`forUpdate`・`forShare`）。これまでは `select` と `order` だけを使い、ほかは受け取って捨てていた。返る行が替わる場合がある。
  モデルの既定の並び・まとめと、件数の上限（`findHardLimit`）は、これまでどおり付けない。
- TypeScript: `QUERY`・`withQuery()` のモデルの `findById` は、`DBModel` でも、その SQL の結果から読むようにした（`find` と、生成したコードと同じ）。同じ名前の表が在る場合は、これまでその表の行を返していたので、返る値が替わる。表が無い場合は、失敗していた呼び出しが動くようになる。
- TypeScript: `DBModel` で読む `hasOne`・`belongsTo` の関連には、`hasManyHardLimit` を掛けないようにした（文書のとおり、`hasMany` だけに掛かる。生成したコードと同じ）。親の数が上限を超える読みは、これまで `LimitExceededError` で失敗していた。
- 5 言語: `QUERY`・`withQuery()` のモデルと、`cte` の名前や副問い合わせを `tableName` に書いた読みは、`forUpdate`・`forShare`（`reload(true)` を含む）を指定すると失敗する。`DBModel` は文を送る前に、生成したコードは生成する時に断る。PostgreSQL と MySQL は、`WITH` などの内側の表の行を外側の `FOR UPDATE` ではロックしないので、これまではエラーなしで、ロックが無いまま動いていた。
  直し方: 元の表のモデルで先に行をロックするか、`QUERY` の SQL の中に `FOR UPDATE` を書く。
- TypeScript: `DBModel` の読みの `offset` は、SQL の文に書かず、引数で送る（`LIMIT 20 OFFSET ?`）。middleware の `execute` が受け取る文と引数が替わる。引数は一覧の最後に入る。`limit` と件数の上限（`findHardLimit`・`hasManyHardLimit`）は、これまでどおり数字を文に書くので、文は件数の種類だけ増える。`buildSelectSQL()` が返す文は替わらない。
- Rust: middleware の `execute` と設定の `logger` が受け取る一覧の引数は、SQLite と、MySQL の一括の書き込みでは、DB に送る JSON の文字列（`Value::Str`）になる（ほかの 4 言語と同じ）。MySQL の条件の一覧は、値の数だけの引数になる。
  前: `Value::Arr`。hook で `Value::Arr` を読んでいる場合は、文字列を読む。PostgreSQL は `Value::Arr` のまま。
- Node.js は 22 以上が必要（これまでは 18 以上）。
- Node.js 26 で SQLite を使う場合は、`better-sqlite3` の 13.2.0 以上を導入する（使える範囲に `^13.2.0` を足した）。11 系までは Node.js 26 に導入できないため、2.4.0 より前の版では、Node.js 26 で SQLite を使えない。Node.js 22・24 では、今までの版も 13.2.0 も使える。
- PHP: MySQL に書く整数と真偽値（`?` だけを書いた値と、それをそのまま返す式の `?`〔`COALESCE`・`IFNULL`・`IF`・`CASE`・`NULLIF(?, NULL)`・`+?`・`(SELECT MAX(?))` など〕。`INSERT`・`REPLACE` の `VALUES` の行・`SET 列 = ?`・`SELECT` の列、`UPDATE … SET 列 = ?`、`ON DUPLICATE KEY UPDATE 列 = ?`、`CALL` の引数、文の中で作る表〔`FROM (SELECT ? AS …)`・`WITH`〕の列のうち書く値にだけ使う物）は、数として渡す。生成したコードの文では、条件の値の整数と真偽値も、数として渡す。手で書いた SQL（`DBModel::execute()`・`DBModel::query()`）の条件の値は、文字のまま渡す。生の SQL で `ENUM` の列に整数や `true` を書くと番号の指定（エラーなしで値が替わる: `ENUM('2','1')` の列に `1` を書くと、`'1'` でなく 1 番目の `'2'`）、`SET` の列ではビットの指定になり、`JSON` の列に書くと失敗する。`ENUM`・`SET` の列には文字を、`JSON` の列には `json_encode` した文字を渡す。`YEAR` の列に `0` を書くと `0000` になる。日付・日時の列に整数を書く場合は、6 桁（`260102`）・8 桁（`20260102`）・14 桁の値は替わらず、ほかの桁数の値は MySQL の数の読み方になる（エラーなしで値が替わる: `20101` は `2020-10-01` でなく `2002-01-01`。失敗しなくなる: `123` は `2000-01-23`）。
  手で書いた SQL の次の値は、文字のまま渡す: 文の中で作る表の列のうち、比べ・並べ替え・ほかの式にも使う物、別の表に渡す物、名前の無い物（`*` で読む物を含む）。変数（`SET @a = ?`）。`ELT(1, ?)`・`CONCAT(?)` などのほかの関数の中の値。これらと、`COALESCE(?, 文字の列)` のように文字の列と並べた値を通して `BIT` の列に整数か真偽値を書く場合は、`CAST(? AS SIGNED)` と書く。書かない場合、`false` は前の版と値が替わる（`BIT(64)` の列には `0` でなく `48` がエラーなしで入り、`BIT(1)` の列では失敗する）。
- PHP の生成したコード（MySQL）: 条件の整数と真偽値を数として渡すため、列の型と違う宣言をしている次の列では、`=` の当たる行が 2.3.17 から替わる。整数・`DECIMAL`・`DOUBLE`・`TINYINT(1)`・`YEAR`・日付・日時・`TIME` の列では替わらない。
  - `ENUM`・`SET` の列を `boolean()`・`bigint()` と宣言している時: ほかの 4 言語の `ENUM` と `boolean()` と同じく、値でなく番号・ビットと比べる。`ENUM('0','1')` の `true` は `'1'` でなく `'0'` の行に当たり、`delete` は、エラーにならずにその行を消す。`false` はどの行にも当たらない。`text()` と宣言し、文字で渡す。
  - 文字の列（`VARCHAR` など）を `bigint()`・`boolean()` と宣言している時: `=` も、一覧と同じく数として比べる。`1` は `'001'`・`'1.0'` の行にも、`0`・`false` は `'00'` と空の文字の行にも、16 桁以上の数は隣の値の行にも当たり、`update`・`delete` でもエラーにならない（`NOT IN` が返す行・消す行からは、それらの行も外れる。一覧と `NOT IN` は 2.3.17 も同じ）。数でない文字の行が在ると、`update`・`delete` は失敗する。列の索引は使われず、大きい表では遅くなる。`text()` と宣言する（文字として比べ、替わらない）。
  - `JSON` の列に整数を渡した時: 文字の `"1"` でなく、数の `1` の行に当たる。
- Python・Rust: MySQL の `BIT` の列を、型を宣言していない生の SQL で読むと、整数が返る。
- TypeScript（MySQL）: `mysqlDeboxPoolOptions` から `typeCast` を外した。これを渡して自分で開いたプールで、`query` を直に呼ぶと、整数は `bigint` でなく mysql2 の値（`number` か文字）で返る。`litedbmodel` を通した読みは替わらない。
- PostgreSQL の配列の列は、配列の型（`@column.stringArray()` など）で宣言する。文字の型で宣言した配列の列は、読む時に失敗になる。
- 生成したコード（PostgreSQL。再生成後）: `TEXT` の列を `json()` と宣言して関連の鍵にすると、関連の読みが失敗する（`operator does not exist: text = jsonb`。2.3.17 では関連先が付いていた）。列を `JSONB` にする。
- 生成したコード（MySQL。再生成後）: `json()` と宣言した `JSON` の列を鍵にした関連は、関連先が付かず、エラーにもならない（数に読める文字の `"7"` などには、付く場合がある。TypeScript では、2.3.17 で文字の値に付いていた）。TypeScript では、`json()` と宣言した `VARCHAR`・`TEXT` の列でも同じになる（2.3.17 では付いていた）。1 つの値を持つ型の列を鍵にする。
- TypeScript の `DBModel`（MySQL）: `JSON` の列を関連の鍵にし、数の `7` と文字の `"7"` のように、書き方だけが同じ値の行を一緒に読むと、どの行にも、先に読んだ値の関連先だけが付く（2.3.17 では、両方の値の関連先が付いていた）。1 つの値を持つ型の列を鍵にする。
- PHP: 終わったトランザクションの文脈で実行する文は、`TransactionClosedError` の失敗にする。文は、トランザクションの中で実行する。
- PHP: Fiber が、トランザクション・`withWriter`・要求の範囲（`Middleware::run`・`Leaves::withTransport`）の中で止まっている間（`Fiber::suspend()` の後）に、ほかの所から来た文と、新しく開くこれらの範囲は、送る前に `ConcurrentFiberError`（種類は `concurrent_fiber`）の失敗にする。
  要求を Fiber やコルーチンで並べて動かす形では使えない。範囲の中で始めて、止まらずに終わる Fiber の文は、これまでどおりその範囲で実行する。
- PHP（MySQL）: `*` を含む文は、実行のたびに、その時の表の列名で読む。前に実行した後で、列の名前や順を替えた場合も正しい。
- PHP（SQLite）: `*` を含む文は、要求（`Middleware::run`・`Leaves::withTransport` の一番外側）ごとに準備し直す。同じ要求の中で列の名前や順を替えた場合は、その要求の間は前の列名で読む。
- TypeScript: MySQL の `passthrough()` の列へ、`createMany`・`updateMany` で `Date` をそのまま渡すと、実行環境の時間帯の時刻の文字（`2026-01-02 12:04:05.006` の形）で書く。JSON の列へは、オブジェクトの中の値として渡す（UTC の ISO の文字になる）。
- TypeScript（MySQL の `DBModel`）: `createMany` と `updateMany` で、`datetime()`・`passthrough()` の列に無効な `Date`（`new Date(NaN)`）を渡すと、SQL を送る前に失敗する。これまでは、`updateMany` と、middleware を登録している時の `createMany` が `NULL` を書いた。`NULL` を書く時は `null` を渡す。1 行の `create`・`update` と、`date()` の列は、これまでどおり。
- TypeScript: `@hasMany` の `limit` に、0 以上の整数でない値を渡すと失敗するようにした。
- TypeScript: `litedbmodel/drivers` の `pgTimeAfter`・`mysqlTimeAfter`・`sqliteTimeAfter` の単位に、型にある 4 つの語（`pgTimeAfter` と `mysqlTimeAfter` は `second`・`minute`・`hour`・`day`、`sqliteTimeAfter` は `seconds`・`minutes`・`hours`・`days`。大文字と小文字は区別しない）でない値を渡すと失敗するようにした。`pgDayAfter` の単位は、これまでどおり PostgreSQL が読む書き方をすべて受け付ける（単位は引数で渡すので、返る値の `value` は `null` になる）。
- TypeScript: MySQL の `passthrough()` の列に書いた一覧やオブジェクトの中の `true`・`false` を、そのまま保存する（例: `{ a: true }`）。これまでは `1`・`0` で保存した。`1`・`0` として読んでいる所は、`true`・`false` を受けるように直す。
- TypeScript: 次の値は、文を送る前に失敗する（配列の列・JSON の列・passthrough の列に書く一覧の値は今までどおり）。
  - 書き込みの値と鍵（`createMany`・`updateMany` を含む）、`findById` の鍵に書く一覧。
  - 条件の値 1 つの所に渡す一覧とオブジェクト（`dbCast()`・`dbUuid()` の値、複合の鍵の組、副問い合わせの条件、JOIN した表の列を含む）。JSON の列と passthrough の列に渡すオブジェクトは今までどおり。
    列の型が決まらない条件では、オブジェクトを断らない: 別の表の列を文字で書いた物（`['notes.name <> ?', 値]`）と、列を関数や式で包んだ物（`LOWER(列) <> ?`）。外から来る値は、渡す前に文字か数かを確かめる。
  - 書き込みの値と鍵、`findById` の鍵に書く `sql` の断片（`` sql`…` ``）。SQL を書く値は `dbRaw()` を使う（`sql` の条件の中に埋める書き方は変わらない）。
  - SQLite・PostgreSQL の `updateMany` の鍵に書く `dbRaw()` などの SQL の値。
  - MySQL の `returning` を指定した `createMany` で、主キーの列に書く SQL の値。
  - 書き込みの値と鍵、`findById` の鍵、条件の値に渡す関数（`[User.a, User.b]` のように列を値の位置に書いた場合を含む）。列どうしの比較は、`` sql`${User.a} = ${User.b}` `` のように `sql` の条件で書く。
- TypeScript（DBModel と、5 言語の生成コード）: MySQL で、文字の列と UUID の列の条件に渡す数と真偽値は、文字として比べる（真偽値は `1`・`0`）。`[User.code, 7]` は `'7'` の行にだけ当たり、`'07'` と `'7abc'` の行には当たらなくなる。`ENUM` の列を `text()` で宣言している時、`[Item.kind, 1]` は、1 番目の値でなく、値が `'1'` の行に当たる。列を関数で包んだ条件（`JSON_EXTRACT(doc, ...) = ?` など）は替わらない。PHP と Go では、1e-4 より小さいか 1e15 以上の小数は、別の書き方（Go の `createMany` を含む）や別の言語で書いた行に当たらない事が在る。文字で渡す。数として比べるには `` sql`${User.code} + 0 = ${7}` `` のように書く。
- TypeScript（MySQL）: 文字の列に数を `createMany()`・`onConflict` で書くと、`create()` と同じ文字で保存する（例: `1.5`・`7`）。これまでは、小数の混ざる一覧の数が `'1.500000…'`・`'7.000000…'`（小数が 30 桁）の形で保存されていた。前の版でその形に書いた行は、そのまま残る。`[列, 7]`・`[列, 1.5]` では当たらず、`<>`・`NOT IN` では残る側になるので、`` sql`${列} + 0 = ${7}` `` のように数として比べて引き、文字の列には文字を書く。`text()` で宣言した `ENUM` の列に、`createMany()`・`updateMany()` で文字と数を混ぜて渡すと、数は番号でなく値として書かれる（2.3.15 と同じ。`create()`・`update()` では番号）。文字にそろえて渡す。
- MySQL（TypeScript は `updateMany()` も。ほかは生成し直した後の一括の書き込み）: 整数か真偽値と宣言した列が、DB では文字の列（`VARCHAR`・`CHAR`・`TEXT`）の時も、1 行の `create()` と同じ文字で保存する（`5`・`1`）。2.3 系の `updateMany` は、生成したコードで `5.000…`（小数が 30 桁）と保存していた。TypeScript の `createMany()`・`onConflict` は、`BIT(64)` の列に 2^63 以上の値も書ける（これまでは失敗した）。 整数と宣言した列に、一括の書き込みで小数を渡すと、整数に丸める。
- TypeScript: 次の所に書いた `dbRaw()` は、失敗せず、SQL として実行する（2.3.16 では `TypeError`）: `findById` の鍵、PostgreSQL の `updateMany` の値、MySQL の `returning: true` の `updateMany` の鍵。
- Python（生成したコード、MySQL・SQLite）: 値 1 つの引数に一覧を渡しても、JSON の文字にして比べない。SQLite と、MySQL の空か 2 つ以上の一覧は失敗になり、MySQL の要素が 1 つの一覧は、その値と同じになる。一覧を受ける引数（`IN` の一覧、まとめて書く行）と、手で書いた SQL に渡す一覧は変わらない。
- PHP（生成したコード）: 引数は宣言した型を持つ（これまでは `mixed`）。値 1 つの引数に一覧を渡すと `TypeError` になる。
- PHP: ライブラリが開く SQLite の接続は、外部キーを有効にする（ほかの 4 言語と同じ）。制約に合わない書き込みは失敗になる。
- PHP: 接続は最初に使う時に開くようにした。接続して初めて分かる誤り（届かない host、違う password、存在しない database、SQLite のフォルダが無いなど）は、`setConfig`・`createDBBase` でなく最初の文で失敗する。設定の値の誤りは、今までどおり設定の時に失敗する。起動の時に確かめる場合は、起動の時に文を 1 つ実行する。
- PHP: `DECIMAL` の列は、`@column.decimal()` で宣言する。小数の型（`float`）で宣言した `DECIMAL` の列は、PHP 8.3 では読めるが、8.4 では失敗する。
- 5 言語（PostgreSQL・MySQL）: `writerConfig`（Python・Rust は `writer_config`、Go は `WriterConfig`）に書かない値は、主の設定の値を使う（`user`・`password`・MySQL の TLS の指定を含む）。
  既定値で動かす値は、`writerConfig` に書く。Go の全部の欄と Rust の `database` は、ゼロ値（`""`・`0`・`nil`）を、書かない値とする。`queryTimeout`（`query_timeout`・`QueryTimeout`）の `0` は、5 言語とも書かない値とする。
- MySQL: `writerConfig` の `queryTimeout`（3 など）が、writer の文に効くようになった（2.3 までは、主の設定の値のままだった）。
- TypeScript・Go・Rust: PostgreSQL の接続の設定（`ConnectionConfig` の `charset`、Go は `Charset`）に UTF8 以外を書くと、設定の時に失敗する。文字は UTF8 で送る。これまでは失敗せず、UTF8 の文字を別の符号化の文字として保存した。`DBConfig` にこの設定は無い。
- TypeScript: 生成した関数で JSON の列に JSON の文字を渡すと、失敗せずに、文書でなく JSON の文字列として保存される（`DBModel` と同じ。これまでの生成した関数は文書として
  保存した）。文字で渡している所は、object を渡すか `dbCast(text, 'jsonb')` にする。
- 5 言語: `returning` を付けない生成した書き込みは `null` を返し、書いた件数も採番の番号（`lastInsertRowid`）も返らない（これまでは `[{ changes: n, lastInsertRowid }]`）。番号が要る所は `returning: true` を付けて、返り値の `values` の主キーを使う。件数が要る所は、手で書いた SQL なら `DBModel.execute` の `rowCount`、モデルの書き込みなら `returning: true` を付けた返り値の
  `values` の数を数える。`rowCount` は `@behavior` のメソッドの中でも読める（DDL の後は 0。`rows` は読めないので、行を読むなら `query`・`find` を使う）。
- TypeScript: 生成した関数は、PostgreSQL の `INT[]` の列を `number[]` で読む（これまでは `bigint[]`）。要素を `bigint` として扱う所を直す。
- Go・Python・PHP: MySQL の `UPDATE` の件数は、条件に一致した行の数になる。件数で「値が替わったか」を見ていた所は、条件に、書く値と違う行だけを選ぶ指定を足す。
- 5 言語（MySQL の生成したコード。再生成後）: 条件に渡した一覧・関連を読む時の鍵・鍵の組は、JSON の 1 つの引数でなく、`DBModel` と同じく、値の数だけの引数（`IN (?, ?, …)`）で渡す。Go・Rust・PHP（`setConfig()` で開いた接続と、`PDO::ATTR_EMULATE_PREPARES` を `false` にした `PDO`）では、1 つの文の引数が 65,535 個を超えると、MySQL が文を断って失敗する（ほかの条件の引数も数える。2 列の鍵の組なら 32,768 組から）。数の列の条件に文字で渡す一覧（`decimal()` の列など）と、`decimal()`・`datetime()` の列を鍵にした関連は、値 1 つに引数を 2 つ使うため、32,768 個からになる。それより長い一覧は、分けて渡す。関連を先に読む時の鍵も同じで、親が 65,535 行を超えると失敗する（鍵の組と、`decimal()`・`datetime()` の鍵は、上の数まで）。親の読みを、`limit` か条件で分ける。middleware や logger で、この文や引数を調べている所は直す。
- 5 言語（MySQL の生成したコード）: 数の列の一覧に、空の文字か数でない文字を混ぜると、その文字は `NULL` と同じに扱う（`IN` ではどの行にも当たらず、`NOT IN` は 1 行も返さない）。`DBModel` は、値 0 と同じと見るか、失敗する。
- TypeScript: `DBModel` の `findById` が返す行の関連は、一度にまとめて読むようにした（`find` と同じ）。文の本数が減り、関連の行数の上限（`hardLimit`・`hasManyHardLimit`）は、一緒に読んだ親の全部を通して数える。
- Go・Rust・Python・PHP と、TypeScript の生成したコード（再生成後）: 関連を読む文を替えた（PostgreSQL と SQLite では、`DBModel` の文と同じ）。鍵が 2 列以上の関連は、PostgreSQL では、鍵の組の JSON（`json_array_elements`）でなく、列ごとの配列（`unnest`）で渡し、SQLite と MySQL では、鍵の列に表の名前を付けない。`QUERY` のモデルへの関連は、`WITH` の位置と、PostgreSQL の鍵の型の決め方が替わる。返る行は替わらない。middleware や logger で、この文や引数を調べている所は直す。
- TypeScript: 親ごとの件数を `limit` で書いた関連は、`hasManyHardLimit` より多い行を返しても、`LimitExceededError` にせず、行を返す（README の説明と、生成したコードの動きのとおり）。この例外を件数の確かめに使っている所は、件数を自分で見る。
- TypeScript: 2 回目の `DBModel.setConfig` は、前の指定を残さずに入れ替える。書き込み先を分けている時は、2 回目にも `writerConfig` を渡す（これまでは、
  PostgreSQL・MySQL で前の書き込み先へ書き続けていた）。
- Go・Python・PHP・Rust の生成した関数は、`@column.passthrough()` の列を文字で読む（整数は `"5"`、バイト列は base64）。これまで整数で読んでいた列を
  整数として使う所は、`@column.bigint()` に書き替える。
- TypeScript・Python・Go・Rust: SQL は、リクエストの範囲の中だけで実行する。範囲の外では `SqlOutsideScopeError`（Rust は種類 `sql_outside_scope` の失敗）になる。
  Node の HTTP サーバのリクエストと、Go の `net/http` のリクエスト（その context を渡す）、Python の Starlette・FastAPI・Django・Flask のリクエスト（`DBModel.set_config` の後）は、それ自体が範囲になる。Python のほかの ASGI は `LiteDBModelMiddleware`、Rust の axum（tower）は `LiteDBModelLayer` を、起動の時に登録する。script・batch・queue の処理・起動時の処理は、`Middleware.run`（Go は `Middleware.Run`、Rust は `litedbmodel_runtime::middleware::Middleware::run`）で囲む。
  `transaction()`・`withWriter()`（Python・Rust の `with_writer`、Go の `WithWriter`）は、範囲の外で呼ぶと、自分が範囲になる。
  PHP は、要求ごとに終わる動かし方（FPM・CGI・Apache のモジュール・LiteSpeed・組み込みサーバ）では変わらない。CLI の script では、範囲の外の SQL は `SqlOutsideScopeError` になるので、`Middleware::run` で囲む。
  - 前: script の最上位で `await User.find([[User.name, 'Alice']])`
  - 後: `await Middleware.run(async () => User.find([[User.name, 'Alice']]))`
- PHP: 対象は、要求かコマンドごとに、スクリプトが初めから終わりまで動く形（FPM・CLI など）。1 つのスクリプトが動き続けて、要求や仕事を次々に受ける形（Swoole・RoadRunner・FrankenPHP の worker mode・キューの worker など）は、対象外とする。
- PHP・Rust: MySQL でない DB に MySQL の TLS の指定（`mysql`）を書くと、`setConfig`・`createDBBase`（`set_config`・`create_db_base`）が、接続を開く前に `driver_error` の `SqlFailure` で失敗する。PHP では、キー `mysql2` と、driver の違う `writerConfig` も同じく失敗する。
- TypeScript: `create`・`createMany`・`updateMany`・条件の `[列, 値]` は、列の型と違う値を書くと型の誤りになる（2.3 系までは通った。例: `[User.id, 'abc']`・`[User.name, 1]`・boolean の列の `1`・decimal の列（型は `string`）の `createMany` の行に書く数 `[User.price, 5]`）。文字や数の選択肢を型にした列（`'a' | 'b'`・`1 | 2`。JSON のフィールドと配列の要素を含む）は、条件と `createMany`・`updateMany` の行では `string`・`number` の型の値を受け付け、そこに直に書いた選択肢に無い値も通る（`create`・`update` で書く値は、直に書いた選択肢に無い値を断る。`Conditions`・`Values` の `add` は、値そのものに直に書いた時は断り、オブジェクトや配列の中は通る）。型の列名を引数にした補助関数などで、別の列の組と混ぜて渡すと型の誤りになる時は、値に `as unknown` を付ける。自分で宣言した `class Base extends DBModel` の型で受けていた条件は、`CondsOf<typeof DBModel>` の型にする。条件を型付けする時は、列の型を足した後のクラスで書く（`const User = UserModel as typeof UserModel & ColumnsOf<UserModel>` なら `CondsOf<typeof User>`）。`CondsOf<typeof UserModel>` で型付けした条件は、`User.find` などに渡すと型の誤りになる（`UserModel.find` には渡せる）。別のモデルで型付けした条件は、その列が全部相手にあっても（相手の列の一部だけを持つモデルでも）型の誤りになる。
- 5 言語: 自分で `BEGIN`（`START TRANSACTION` を含む）を実行して始めたトランザクションの中で `transaction()` を呼ぶと、関数を実行せずに失敗する。自分で始めたトランザクションは、そのまま続く。
  書き直し方: 自分の `BEGIN` と `COMMIT` をやめ、全部の文を 1 つの `transaction()` の関数の中に入れる。または、自分のトランザクションを終わらせてから `transaction()` を呼ぶ。
  要求が終わる時に開いたままのトランザクションは、取り消される（TypeScript の SQLite は、全部の要求が 1 本の接続を使うので、開いたまま残る）。
- Go: アプリケーションが自分で開いた MySQL の接続を渡して `transaction()` を呼ぶと、その前にその接続で実行した `SET TRANSACTION READ ONLY`（次の 1 回だけの指定）は効かない。
  書き直し方: `SET SESSION TRANSACTION READ ONLY` で指定する。分離レベルの指定（`SET TRANSACTION ISOLATION LEVEL …`）は、これまでどおり効く。
- TypeScript: `transaction()` の `connection` に、別の DB の `acquireConnection()` で取った接続を渡すと、関数を実行せずに失敗する（ほかの 4 言語と同じ）。書き直し方: 接続を取った物と同じクラス（`DBModel` か、同じ `createDBBase()` の戻り値）の `transaction()` を呼ぶ。
- 5 言語: トランザクションの `BEGIN`・分離レベルの `SET`・`COMMIT`・`ROLLBACK` を、middleware の `execute` が受ける（TypeScript の `DBModel.transaction` は、これまでどれも渡さなかった）。文の数を数える middleware は、トランザクション 1 回につき 2 回以上増える。
- 5 言語: DB が取り消したトランザクションは、成功を返さずに失敗する（TypeScript・Python・PHP は `TransactionRolledBackError`、Go・Rust は種類 `transaction_rolled_back` の失敗）。
- 5 言語: middleware の hook が `BEGIN`・`COMMIT` を DB へ渡さない場合、`transaction()` は失敗する。`COMMIT` の後に hook が投げた例外は、確定した後の失敗として返る（トランザクションは流し直さない）。
- TypeScript: `@column.number()` は使えない（モデルの宣言で失敗する）。`bigint()`・`float()`・`decimal()` に書き替える。`DECIMAL`・`NUMERIC` の列は `decimal()` にする（MySQL でも PostgreSQL でも、`float()` と宣言すると読みが失敗する。2.3 系の `number()` は値を返していた）。生成した関数の引数の型の `number` も同じ。
- コードの生成（`generateBehaviors`）には、TypeScript 5 か 6 の compiler API が要る（`npm install --save-dev typescript@6`）。TypeScript 7 を使うプロジェクトは、typescript はそのままで、`@typescript/typescript6` を追加する。
- コードの生成: 関連の `where`・`order`、モデルの `filter`・`order`・`group`、`@behavior` のメソッドで使うオブジェクトと一覧の定数は、`as const` を付けて宣言する（`const STATUS = { ACTIVE: 'active' } as const`）。日時の定数は文字で宣言し、`new Date(AT)` と書く。
  付けていない場合、Go・Python・PHP・Rust は、直す場所と書き方を示して生成が失敗する。TypeScript では、読みに使う関連の `where` とモデルの `filter` は、生成したコードが読むたびに評価する。ほかは、そのメソッドを生成せず、書いたままで動かす。
- TypeScript: `@column.custom()` は無い。列は `@column.text()` などで読み、変換は getter か使う所で書く。
- TypeScript: `litedbmodel/scp` の宣言エンドポイントの API（`Endpoint`・`EndpointSet`・`…Endpoint`・述語の型・`emitBehaviorModule`）は無い。使っていた所は、クラスの `@behavior` のメソッドに書き替えて、`generateBehaviors` で生成し直す。
- TypeScript: 2.3.12 の入口 `litedbmodel` に在った名前のうち、無くなった物がある（条件の古い書き方・`castTo*`・列のメタ情報の関数など）。「Removed」と、「1 系から移る人の手順」の「1 系の名前と替わり」の表で確かめる。
- Rust: 自分で `Driver` と `TxConnection` を実装して渡していた接続は、`UserConnection` の実装に替え、`with_connection` で渡す。`prepare(sql).all(params)` は `query(sql, params)`、
  `prepare(sql).run(params)` は `execute(sql, params)` になり、行は `Row::new` で作る。`begin_tx` は要らない（`BEGIN`・`COMMIT`・`ROLLBACK` は `execute` に渡る）。
- Go・Python・PHP・Rust: 起動の設定は `DBModel`（`SetConfig`・`set_config`・`setConfig`）で行い、欄の名前と単位は TypeScript の `DBConfig` と同じ。接続を待つ時間は `timeout`（秒。0 は上限なし。指定が無ければ 30 秒。これまでの `connectTimeoutMillis` はミリ秒）、`queryTimeout` も秒で書く。
- Go: `DBModel.SetConfig` で開く SQLite は、`:memory:` の時は接続を 1 本にし、同時の 2 つ目の要求は `timeout` まで待つ。ファイルの DB では、使わない接続を `idleTimeoutMillis`（指定が無ければ 10 秒）で閉じる。その接続に付けた `ATTACH`・`PRAGMA`・一時の表は、閉じた時に消えるので、残したい時は値を大きくする。`OpenSqlite` を自分で呼ぶ時の動きは替わらない。
- TypeScript: middleware を登録している時も、`DBConfig` の `timeout: 0` は待ちの上限なし、MySQL の `max: 0` は本数の上限なしになる（これまでは、登録すると 30 秒と 10 本になった）。上限が要る時は、値を書く。
- 5 言語: 接続の設定（`SET`）は、接続を作る時に 1 回だけ送り、返す時に戻さない。同じ接続に自分で `SET` を送ると、次にその接続を使うリクエストに残る。
- 5 言語: `returning: true` の戻りは `PkeyResult`（`key`・`values`。主キーだけ）になる（これまでの生成した関数は、指定した列の行の一覧を返した）。Go・Python・PHP・Rust で、鍵が文字の列か型の混ざる複合キーの時は、専用のクラスになる。
- 5 言語: MySQL で、DB の trigger が主キーを書き替える表では `returning: true` を使わない。返る主キーは、書き替える前の値になる。
- 5 言語: MySQL の手で書いた `INSERT`・`UPDATE … RETURNING` は、`/*scp:pk=…*/` の注釈を付けても失敗する。書いた行は別の `SELECT` で読む。
- SQLite: `updateMany` に同じ行を 2 回渡すと、どちらの値が残るかは決まらない。1 回の呼び出しに同じキーを 2 回入れない。
- TypeScript の PostgreSQL: `DBModel` も生成したコードも、同じ文の 2 回目から準備した文（prepared statement）を使う。PgBouncer を transaction の方式で `max_prepared_statements` を設定せずに使う場合、Amazon RDS Proxy で接続の固定を避けたい場合、アプリケーションを動かしたまま表の定義を変える場合は、接続の設定に `preparedStatements: false` を指定する。動かしたまま列の型を替えた場合は、process を起こし直すか、`preparedStatements: false` を指定する。
- TypeScript: `DBModel` の読みの `OFFSET` は、値を文に書かず引数で送る（`LIMIT` の数は、これまでどおり文に書く）。middleware が受け取る文と引数が替わる。返る行と `buildSelectSQL` の結果は替わらない。
- Go: PostgreSQL の接続は、`PGSSLMODE` の指定に従う（指定が無ければ今までと同じ）。
- Go: トランザクションの間、同じリクエストの別の goroutine の SQL は、トランザクションが終わるまで待つ。`DBModel.Transaction` の関数の中の SQL には、関数が受け取った context を渡す（外の context を使うと、待ちの上限で失敗する）。
- Rust: `DBConfig`・`ConnectionConfig`・`ResolvedConnectionConfig` に欄 `postgres`（PostgreSQL の TLS）が増える。全部の欄を書いて作るコードは、`postgres: None` か `..Default::default()` を足す（`ResolvedConnectionConfig` は `Default` が無いので、`postgres: None` を足す）。
- TypeScript: 生成した `create`・`createMany` の PostgreSQL・MySQL の失敗は、driver の失敗のまま出る（これまでは `SqlFailure`）。失敗の種類は、driver の番号（PostgreSQL の `23505`、MySQL の `1062` など）で分ける。
- TypeScript・Python・Go・Rust: 1 つのリクエストは、使う pool ごとに接続 1 本を、リクエストの終わりまで持つ。pool の大きさ（`max`）は、同時に動くリクエストの数に合わせる。
- 生成した `createMany` の一覧の要素には、行でなく `null`（Python は `None`）を入れない（宣言の型に反する。PHP は警告が出て、主キーを返すものは失敗する）。
- TypeScript の生成した関数: 型で必須の欄（`name: string`）を持たない行を、一覧の引数に入れない（宣言の型に反する）。書いたままのメソッドではその列に DB の既定値が入り、生成した関数では `NULL` が入る。渡さない事の在る欄は `name?: string` と宣言する（どちらも既定値になる）。
- Go・Rust・Python・PHP（再生成後）: 生成した関数が返す行の関連は、欄でなくメソッド（Python は property）で読む。行の型は `UserWithPosts` などでなく、モデルの
  名前（`User`）になる。
  - Go: `users[i].Posts` → `posts, err := users[i].Posts(ctx)`。
  - Rust: `user.posts` → `user.posts()?`（`&[Post]`。1 行の関連は `Option<&User>`）。
  - Python: `user.posts` のまま（名前はモデルに宣言したとおり）。型の名前を書いている所を `User` に直す。
  - PHP: `$user->posts` → `$user->posts()`。
- Go・Rust・Python・PHP・TypeScript（再生成後）: 全部の列を読む行の型の名前は、モデルの名前から終わりの `Model` を除いた物になる。一部の列だけを読む行の型は、その前にメソッドか関連の名前が付く。`UserModel` と `User` のように、除くと同じ名前になる 2 つのモデル（別のファイルの、同じ名前のクラスを含む）を 1 つのクラスのメソッドで読むと、生成が両方の名前と表を示して失敗する（公開版では、行の型の名前がメソッドごとに付くので、生成できた）。モデルのクラスの片方の名前を替える。表の名前（`@model('users')`）は替えなくてよい。
- Go・Rust・Python・PHP: 関連を宣言したモデルの行を JSON にしても、関連は出ない（列だけが出る。TypeScript と同じ）。関連を JSON に含める所は、行と読んだ関連を応答用の型に詰める。
- Go: 関連を宣言したモデルの行は、欄の名前を書かずに（`User{1, "a"}` のように）作れない。欄の名前を書く（`User{Id: 1, Name: "a"}`）。別々の読みで返った行は `==` で等しくならないので、列を比べる。
- Rust: 関連を宣言したモデルの行には、ライブラリが使う欄（`_row`。読み書きしない）が増える。自分で作る時は `User { id: 1, ..Default::default() }` のように書き、分解する時は `..` を足す。欄の取り出し（`let name = user.name;`）は替わらない。
- PHP: 関連を宣言したモデルの行どうしの `==` は、列だけでなく、関連を読むための参照も比べる。行を比べる所は、列を比べる。
- TypeScript の SQLite: バイト列（`Buffer`・`Uint8Array`）は BLOB で保存する。公開版はオブジェクトの JSON の文字（`{"0":1,"1":2}` など）で保存していたので、公開版で書いた行は、その文字のまま残る。
- TypeScript: MySQL の JSON の列を `@column.passthrough()` で宣言し、`createMany`・`updateMany` に `Date` をそのまま渡すと、失敗せずに、環境の時間帯の時刻が文字で入る（例: 日本時間の環境で `"2026-01-02 12:04:05.000"`）。2.3 系では失敗していた。UTC で入れる場合は `toISOString()` の文字を渡す。1 行の `create`・`update` は、2.3 系と同じに失敗する。
- TypeScript: 条件に渡した `Date` は、`[列, 値]` と `[列, [値]]` のほか、`dbIn()`、列の `eq()`・`in()`・`lte()`・`between()` など、列と同じ型の `dbCast()`・`dbCastArray()`、副問い合わせの条件でも、書いた時と同じ形で比べる。これまでは、PostgreSQL ではタイムゾーンの無い `TIMESTAMP` の列（UTC でない時間帯で動かす時）、MySQL と SQLite では日付の列（時間帯に依らない）で、書いた行が見つからない場合や、違う行に当たる場合が在った。値をずらして合わせている所は、ずらさずに `Date` を渡す。
- Go（PostgreSQL）: middleware が受け取る引数のうち、`DBModel.Execute`・`DBModel.Query` に `[]byte` で渡した値は、`string` の型ではなくなる（文字列を基にした、公開しない型）。`arg.(string)` で受けている middleware は、`fmt.Sprint(arg)` で文字列にする。`string` で渡した値は、これまでどおり `string`。
- 5 言語: 関連の鍵に、4 バイトの小数の列（PostgreSQL の `REAL`、MySQL の `FLOAT`）を使わない。`0.1` のように 4 バイトでちょうど表せない値の鍵では、エラーにならずに子が空になるか、データベースの `JOIN` では付かない子が付く（親が 4 バイト、子が 8 バイトの時）。TypeScript の `DBModel` では、2.3 系までと同じ動き。鍵は `DOUBLE PRECISION`・`DOUBLE` か `DECIMAL`・`NUMERIC` にし、2 つの列を同じ型にする。PostgreSQL の列を替える時は `ALTER TABLE 表 ALTER COLUMN 列 TYPE DOUBLE PRECISION USING 列::text::double precision` と書く（`USING` を書かないと、`0.1` が `0.10000000149011612` になる）。MySQL の `ALTER TABLE 表 MODIFY 列 DOUBLE` でも、`0.1` が `0.10000000149011612` になるので、列を替えた後に、元の値から書き直す。

### Added

- TypeScript: `BIGINT[]` の列の宣言 `@column.bigintArray()` を足した。値は `(bigint | null)[]` で、安全な整数の範囲を超える値も、そのまま読み書きする（MySQL・SQLite は JSON の文字で持つ。生成する Go・Rust・Python・PHP の要素は 64 bit の整数か null）。

- TypeScript の `litedbmodel/eslint-plugin`: 別の DB で取った接続と、`BEGIN` を送った接続を、`transaction()` の `connection` に渡している所と、`execute()` で `BEGIN` を送った後に `transaction()` を開いている所を知らせる規則 `no-misused-transaction-connection`（`recommended` に error で含む）。型情報つきの lint では、ファイルをまたいで宣言を追う。
- 5 言語: `@behavior` のメソッドで読んでいない関連も、返った行から読める（最初に使う時に、同じ読みで返った全部の行の分を 1 文で読む）。Go は `user.Posts(ctx)`、Rust は `user.posts()`、Python は `user.posts`、PHP は `$user->posts()`、TypeScript はモデルのプロパティ。メソッドの中で関連を読むのは、先に読むだけで、型も読み方も変わらない。
- Go・Python・PHP・Rust: いまトランザクションの中かを聞く口を、`DBModel` と `createDBBase` で作った基底に足した（`InTransaction(ctx)`・`in_transaction()`・`inTransaction()`）。TypeScript の `DBModel.inTransaction()` と同じで、その DB のトランザクションの中だけ真になる。
- Python: psycopg・PyMySQL で自分で開いた接続を、`PostgresDriver.from_connection(conn)`・`MysqlDriver.from_connection(conn)` で渡せる。
  接続は閉じず、設定も変えない。autocommit でない接続でも、トランザクションの外の文は、文ごとに確定する。自分で始めたトランザクションの中では、呼び出しはその一部になる。
  autocommit でない接続では、自分で流した `SELECT` でもトランザクションが始まるので、続く書き込みは自分で `commit()` するまで確定しない。
- Rust: 自分で開いた接続に `UserConnection` を実装し、`with_connection(&connection, || …)` の中で、生成した関数と `DBModel` を呼べる。失敗は
  `SqlFailure::of_code` に DB の番号を渡して作る。
- 5 言語: `@behavior` のメソッドの中に `transaction()`・`withWriter()` を書ける（`createDBBase()` で作った基底でも書ける）。生成したコードは、メソッドと同じ所で、渡した指定のとおりに開く。`connection` の指定は、生成の時に失敗する。
- Go・Python・PHP・Rust: `DBModel` と `createDBBase()` の基底に `execute`・`query` を足した（Go は `Execute`・`Query`）。自身で書いた SQL を、設定した DB で実行できるようにした。
  トランザクションの中で呼ぶとその一部になり、外では書き込みも実行する。`execute` は行と件数、`query` は行を返す。
- Go・Python・PHP・Rust の生成: `or()` の中の条件も `SKIP` で省ける（1 つの `or()` につき、省ける条件は 4 つまで。5 つからは生成が失敗する）。
- Go・Python・PHP・Rust の生成: バイト列の列に、`Uint8Array` の引数で書き、条件にできる（`create`・`createMany`・`updateMany`・条件）。4 言語では base64 の文字列で渡す。一覧（`IN`）と `updateMany` の鍵には使えない（生成が失敗する）。SQLite は 3.41 以上が要る。
- Go・Python・PHP・Rust の生成: `createMany`・`updateMany` で、どの行にも同じ SQL の値（`dbNow()`・`dbRaw()`）を書ける。
- 生成できない書き方の失敗の文に、代わりの書き方を出す。
- PHP: 生成したコードは、行の欄の型を `assert` で確かめる。開発と CI では `zend.assertions=1` にすると、型の食い違いが最初の呼び出しで分かる。

- TypeScript: 条件を、列の関数が返すオブジェクトでも渡せる（`User.find({ ...User.age.gt(18), ...User.is_active.eq(true) })`）。
  同じ列の条件を 2 つ重ねて書ける。`Conditions` の `build()` の結果も、そのまま渡せる。
- TypeScript: `sql` の一覧の値に `bigint[]` を書ける。
- TypeScript: 書き込みの値に `dbNow()`・`dbRaw()`・`dbDynamic()` を書ける。`dbNow()` は、その DB の今の時刻になる。
- TypeScript: `ascNullsFirst()`・`ascNullsLast()`・`descNullsFirst()`・`descNullsLast()` を MySQL でも使える。
- TypeScript: `returning: true` を付けた書き込みの型は `PkeyResult` で、そのまま `findById` に渡せる。
- Go・Python・PHP・Rust: 操作の種類ごとの middleware で、書く値と返す行を替えられる。生成したコードの再生成が要る。
  - 値: `values(列)` で読み、`set(列, 値…)` で替える（値が 1 つなら全部の行に、行の数だけ渡せば行ごとに）。文が書かない列、値が SQL の列、`updateMany` の鍵、行によって省く列、MySQL で返す主キーを知るために使う列は替えられず、SQL を送らずに失敗する。バイト列は base64 の文字で読み書きする。
  - 行: `next` の後の行を `rows` で読み、`setRows`（Python・Rust は `set_rows`）で替える。`next` を呼ばずに行を渡すこともできる。
  - 例（Python）: `if call.has_column("tenant_id"): call.set("tenant_id", tenant)`
- TypeScript: `Middleware.run(fn, { inherit: false })` は、`DBModel.use` で登録した middleware を引き継がないリクエストの範囲を開く。中で登録した物は、その範囲だけで働く。Python・PHP の `with_middleware_scope`・`withMiddlewareScope` の `inherit`、Go の `WithEmptyMiddlewareScope`、Rust の `with_middleware_scope_opts` と同じ。
- Rust: `remove_middleware` と `remove_method_hook` で、登録した middleware を 1 つずつ外せる。
- Go・PHP・Rust・Python: `DBModel` の全部の接続 pool を閉じられるようにした（Go の `CloseAllPools()`、PHP の `DBModel::closeAllPools()`、Rust の `close_all_pools()`、Python は `close_all_pools()` を引数無しで呼ぶ）。閉じた後の文は設定の前と同じ失敗になり、設定し直せば使える。PHP の `keepAlive` の持続接続は、プロセスの終了まで残る。
- TypeScript: `closeAllPools()` は、`createDBBase()` で作った SQLite の接続も閉じるようにした。
- PHP: SQLite で `timeout` を指定すると、ロックされた DB を文が待つ秒数になるようにした。指定が無ければ、PDO の 60 秒で待つ。
- Rust: 上限を超えた読みの失敗（`LIMIT_EXCEEDED`）の `source()` から、`LimitExceededError`（`limit`・`count`・`context`・`model`・`relation`・`message`）を取れるようにした。定数 `LIMIT_CONTEXT_FIND`・`LIMIT_CONTEXT_RELATION` も使える。
- 5 言語: `@behavior` のメソッドの `limit`・`offset` は、省ける引数（`limit?: Int`）にできる。省くとその句は文に入らず、`limit` を省いた時はモデルの `findHardLimit` が効く（`find()` と同じ）。`limit`・`offset` は 0 以上だけを受け、負の数は `DBModel` と同じ文で失敗する（引数で受けた時は文を送る前、定数で書いた時は生成の時）。MySQL と SQLite では、`offset` は `limit` と一緒に渡す。
- Go・Python・PHP・Rust: トランザクションを、先に取った接続で開ける（TypeScript の `acquireConnection()` と `connection` の指定）。接続は `DBModel` と基底の `AcquireConnection`・`acquire_connection`・`acquireConnection` で取る。Go（`ConnectionOf(conn)`）・Python・PHP では、自身で開いた接続も渡せる。
- Go・Python・PHP・Rust: 読みの接続の pool を取り出せる（Go は `Pool`、Python は `get_pool`、PHP は `getPdo`）。Rust は、開いている本数と空いている本数を `pool_status` で返す。
- 5 言語: PostgreSQL の TLS を接続の設定の `postgres.ssl`（Go は `DBConfig.Postgres.SSL`）で指定できる。欄は MySQL の TLS の設定と同じ（`ca`・`cert`・`key`・証明書の確認・名前の確認）。指定した接続は `PGSSLMODE` に関わらず TLS だけで接続し、`false` を指定しない限り証明書と名前を確認する。指定しない接続は今までと同じ。`ca` などは TypeScript・Go・Rust が PEM の内容、Python・PHP が file の path。`ca` を省く確認は、PHP では libpq 16 以上の `sslrootcert=system`、Python では Python の `ssl` の既定の CA の一覧の file（`SSL_CERT_FILE`、無ければ OpenSSL の既定）を使う。Python では、その file が無い環境で `ca` を省くと、接続に失敗する。MySQL・SQLite の設定に `postgres.ssl` を書くと、`setConfig`・`createDBBase` で失敗する。Rust の PostgreSQL は、この設定で初めて TLS を使える。

### Changed

- 5 言語: 生成したコードは、`@column.bigint()` と宣言した列の `SUM` などの計算の値（PostgreSQL の `numeric`、MySQL の `DECIMAL`）を、整数として読む（`DBModel` と同じ）。小数と、符号付き 64 bit を超える値は失敗になる。
- PHP: SQLite に、整数・真偽値・小数を、数として渡す（ほかの 4 言語と同じ）。集計や VIEW の列を、数と比べられる。
- TypeScript・Go・Python・Rust: MySQL の `BIT(1)` の列を `boolean`、`BIT(n)` の列を整数と宣言すると、入っている値のまま読む。整数の範囲（符号付き 64 bit）を超える値は、TypeScript・Go・Rust では失敗になり、Python ではそのまま返る。
- PHP: MySQL の `BIT` の列に、整数と `true` を入っている値のまま書く（数として渡す位置は、「更新の前に確認する変更」に記載）。
- TypeScript: `litedbmodel/scp` の `LimitExceededError` は、`litedbmodel` の入口の物と同じクラスになる。`count`・`model`・`relation` のほかに、`actualCount`・`modelName`・`relationName` でも読める。
- 5 言語: 生成した関数の `LimitExceededError` の `model` は、モデルのクラスの名前になる。関連の上限では、関連を宣言したモデルの名前（どちらも `DBModel` と同じ）。
  - 前: 読みはメソッドの名前（`posts`）、関連は表の名前（`conf_posts`）。後: `PostModel`・`UserModel`。
- 5 言語: 生成したコードで関連が上限を超えた時、`LimitExceededError` の `count` は、全部の件数でなく上限 + 1 になる（上限 + 1 件で読みを止める。`DBModel` と同じ）。
- Python・PHP・Go・Rust（再生成後）: 生成した関数の失敗の文が替わる（`operation 'n0' failed under 'fail' policy: …` → 前置きの無い、元の失敗の文）。
  文を照合せず、元の失敗を見る（Python は `__cause__`、PHP は `getPrevious()`、Go は `errors.As`、Rust は `source()`）。
- Go・Python・PHP・Rust: PostgreSQL・MySQL の制約の違反の失敗の種類は、`constraint_violation` になる（これまでは `driver_error`）。
- 5 言語: PostgreSQL・MySQL の失敗の文の先頭に `non-SQLite driver error:` を付けず、driver の文を返すようにした。`[SQLITE_…]` は変わらない。
  文で判定している場合は、`kind` に替える。一意・NOT NULL などの区別は、元の失敗の番号（PostgreSQL の SQLSTATE、MySQL の番号）で見る。
- Rust: PostgreSQL の `UUID` の列を読む時間を縮めた。
- 5 言語（再生成後）: 生成したコードは、DB の行を途中の形にせず、宣言した型で直に読む。返る値は替わらない。
- 5 言語: 値の型の失敗の文は、期待した型と届いた型、分かる場合は列の名前を示す。
- TypeScript: MySQL の失敗の例外の `sql` は、引数が `?` のままの文。
- TypeScript: 生成した関数は、列の実際の型が宣言と違う時、宣言の型に直せる値は直して返し、直せない値は失敗になる。どの組み合わせが直せるかは約束しない。列の型と合う宣言を書く（ほかの 4 言語は失敗）。
- 中の口（leaf・自前の接続・`SqlFailure` の struct 式）を直に使うコードは、`bc generate` の再生成と、型・欄の書き替えが要る。TypeScript の PostgreSQL で、型の分からない鍵（`@column.passthrough()`）の関連は、生成の時に失敗する。
- 5 言語: MySQL で `returning: true` を付けた時、middleware の `execute` が受ける文の末尾に `RETURNING id` は付かない。
- MySQL の生成したコード: 関連を読む SQL の形が替わる。親が 1 つの読み（`findById`・`findOne` から始まる整数 1 列の関連）は `WHERE 鍵の列 = ?`、ほかは `IN (?, ?, …)` の形になる。ログと middleware の `execute` が受ける文が替わる。返る行は同じ。`DBModel` が関連の鍵を渡す形は、これまでどおり。
- 5 言語: 1 つのリクエストの範囲は、接続プールごとに接続を 1 本使う。同じ範囲の中で並行に呼んだ SQL は、その接続で順に実行される。トランザクションの再試行も同じ接続で行う。
- TypeScript: 条件を作る関数の返すオブジェクトの鍵が替わる（例: `{ age: … }` → `{ 'age > ?': … }`）。`find` などに渡す使い方は替わらない。
- 5 言語（再生成後）: `@column.date()` の列に渡した `Date` は、プログラムが動く所の時間帯の日付になる。3 つの DB と `DBModel` で同じ。
- TypeScript（PostgreSQL・SQLite）: 条件に渡した一覧、`findById` の複数のキー、関連を読む時の親のキーは、件数に依らず 1 つの引数で渡す
  （PostgreSQL は配列、SQLite は JSON）。返る行は替わらない。MySQL では、値の数だけの引数（`IN (?, ?, …)`）で渡す。
- TypeScript: 条件の SQL に渡した `Date`（`sql` タグ、文字の条件）は、比べる列と同じ形で渡す。

- TypeScript: `behavior-contracts` は peerDependencies になった。npm が 1 つだけ入れる。
- Go・Python・PHP の MySQL で、`UPDATE` の件数が、替わった行の数から、条件に一致した行の数になる（TypeScript・Rust・PostgreSQL と同じ）。
- 5 言語: `writerStickyDuration`・`useWriterAfterTransaction`（接続の設定と `transaction` の指定）を削除。書き込み用の接続を一度使ったリクエストは、終わりまで書き込み用を使い、次のリクエストには持ち越さない。2 つの指定を書いているコードは、書いた行を消す。TypeScript の型と、Go・Rust の欄と引数は build が失敗する。Python は接続の設定（`build_routing_config`）と `TransactionOptions` に渡すと `TypeError`、PHP は名前付きの引数で渡すと `Error`（`setConfig`・`buildRoutingConfig`・`TransactionOptions`。`DBModel::transaction` の指定の array に書いた分も同じ）。PHP で位置で渡していた分は、失敗せずに使われない。
- Python・PHP・TypeScript: 生成した関数は、行を宣言した型のクラスで返す。
- Go・Rust: 生成した関数が返す行の型の名前が、メソッドの名前に基づく名前（`PostsRow` など）から、モデルのクラスの名前（`Post` など）になる。一部の列だけを読む行の型は、その前にメソッドか関連の名前が付く。型の名前を書いている所は書き替える。
  - Python: `user[0]["email"]` を `user[0].email` に書き替える。
  - PHP: 読み方（`$user[0]->email`）は同じ。型を `\stdClass` と宣言した関数に渡している箇所は、生成されたクラスか `object` に書き替える。
  - TypeScript: 読み方は同じ。
- Python・PHP: オブジェクトの引数は、生成されたクラスで渡す。
  - Python: `create_many([{"email": "a@x", "name": "A"}])` を `create_many([NewUser(email="a@x", name="A")])` に書き替える。
  - PHP: `createMany([(object) ['email' => 'a@x', 'name' => 'A']])` を `createMany([new NewUser(email: 'a@x', name: 'A')])` に書き替える。
- Python: 使用できる版は 3.12 以上（これまでは 3.9 以上）。3.9〜3.11 は、この版から対象外。
- Python: 計算した `NUMERIC`・`DECIMAL` の値（`SUM` など）は、小数部の有無にかかわらず文字列で返す。ほかの 4 言語と同じ値になる。
  `SELECT SUM(amount) AS total` を整数で受けている箇所は、SQL に `CAST` を書くか、`int(…)`・`Decimal(…)` で受ける。
  - 前: `total` は `3`。後: `total` は `"3"`。
  - `NUMERIC` の列をキーにした関連を、列の型を宣言せずに `@behavior` で記述している場合も、キーが文字列になる。
- Go・Rust: MySQL の `DATETIME(n)`・`TIMESTAMP(n)` の列は、宣言した桁数の小数を返す（`DATETIME(6)` の `04:30:00.5` が `04:30:00.500000` になる）。
- Go・Rust: PostgreSQL の `TIMESTAMPTZ` の列は、時差を付けて返す（`2024-06-15 10:30:00` が `2024-06-15 10:30:00+00` になる）。
- Go: middleware が受け取る読み取りの行は `Rows` 型になる。行数は `rows.Len()`、中身は `rows.Maps()`、作る時は `NewRows` を使う。
  - 前: `if rows, ok := out.([]wire.WireValue); ok { n += len(rows) }`
  - 後: `if rows, ok := out.(litedbmodel_runtime.Rows); ok { n += rows.Len() }`
- Go: `query` の middleware の `next` は `Rows` を返し、hook が返した `Rows` が読みの結果になる（`RawQuery` も生成した読みも同じ）。
  - 前: `rows, _ := out.([]bc.Value)`
  - 後: `rows := out.(litedbmodel_runtime.Rows).Maps()`
- Rust: `is_connection_error` は、`SqlFailure` のほかに、生成した関数と `DBModel::transaction` の失敗（`BehaviorError`）も受ける。
- Go: `RawExecute`・`RawQuery` は、行を `[]map[string]any` で返す。
  - 前: `name, _ := rows[0].(*bc.Obj).Get("name")`
  - 後: `name := rows[0]["name"]`
- Rust: middleware の `SeamResult::Rows` と `raw_query`・`raw_execute` は、行を `Row` 型で返す。列の値は `row.get` で読み、作る時は `Row::new` を使う。
  - 前: `if let WireValue::Row(r) = &rows[0] { … r.entries … }`
  - 後: `let name: Option<String> = rows[0].get("name")?;`
- Rust: `bc generate` の `--shared-types-import` を `litedbmodel_runtime::generated` に替える（これまでは `litedbmodel_runtime`）。
- Rust: 関連の組み立ての関数（`attach_to_parent`・`dedupe_key_tuples`・`group_by_key`・`key_identity`）は公開しない。生成コードは使わない。
- Go・Rust: `behavior-contracts` のパッケージに依存しない。Rust の `litedbmodel_runtime::Value` の書き方は変わらない。
- 5 言語: 使う人が書かない名前を公開しない。公開する名前は [API の一覧](docs/api/README.md) を参照。
  - Go: `Execute`・`Run`・`RunGuarded` の代わりに `DBModel.Execute`・`DBModel.Query` を使う。
  - Rust: モジュールの経路は `litedbmodel_runtime::middleware`・`web`・`exec_context`（`Middleware` trait）が残る。ほかはクレートの直下から import する。`seam_execute`・`seam_run` の代わりに `DBModel::execute`・`DBModel::query` を使う。
  - Python・PHP: 名前はサブモジュール・名前空間に残るが、版の間の互換は保証しない（PHP は `@internal` を付けた）。
  - Rust・Python・PHP: `run_guarded`（PHP は `runGuarded`）は削除した。SQL を直接書く書き込みは、`transaction` の中で `DBModel` の `execute` を使う。
- Python・PHP・Go・Rust: 操作の種類ごとの middleware（`find`〜`delete`・`query`）が、生成したメソッドでも呼ばれる（公開版は登録できても、生成したメソッドからは呼ばれなかった）。hook の形は公開版と同じ。生成したメソッドでは、hook が受ける引数は `MethodCall` 1 つで、条件を足す・書く値を替える・返す行を替える・`next` を呼ばずに行を無しにすることができる（`create`・`createMany` には条件を足せない）。`query` の hook は公開版のまま（Go の `next` の型は「`query` の middleware の `next`」の項）。TypeScript の `DBModel.use` で登録した hook は、4 言語の生成したコードでは働かない。その種類の hook（`count` を含む）を登録したまま 4 言語を生成すると、2.3.13 と同じく、場所を示して失敗する。登録は、生成が読むファイル（モデルと `@behavior` のクラス）の外の、アプリケーションの起動の所に置き、hook は使う言語ごとに書いて登録する。
- `litedbmodel/scp`: 呼ばれていなかった、操作の種類ごとの middleware の設定（`methods`・`find`・`create`・`query` など）を削除。
  SQL ごとの `execute` を使う。`DBModel` の middleware は変わらない。
- TypeScript: `litedbmodel/scp` の middleware の登録の口（`use`・`createMiddleware` など）と型を公開しない。`litedbmodel` の
  `DBModel.createMiddleware` で作り、`DBModel.use` で登録する。
- 5 言語: MySQL の `returning: true` は、主キーが分かっている時（渡した値・AUTO_INCREMENT の 1 件）は何も読まず、ほかの時は、書いた接続の同じトランザクションで読む（多くは 1 文。AUTO_INCREMENT の `createMany` と、複数行の `onConflictIgnore` は、複数の読みを送る）。
  `updateMany` は、書く行を先に読んで押さえる。
  渡した値を返す列は、整数・`text()`・`uuid()` と宣言した主キー。DB の列が日付や数で、DB の持つ書き方と違う値を渡した時（`DATE` の列に `'20240102'`、`DECIMAL` の列に `'1e2'`）も、渡した値が返る（`DBModel` の `createMany` は、前は DB の値 `'2024-01-02'` を返していた）。DB の値が要る列は、`date()`・`decimal()` など、列の型で宣言する。
- 5 言語: MySQL で、`update` が主キーを違う値に書き替える時の `returning: true` は、送る前に失敗する（同じ値を書く時は成功する）。
- 5 言語: MySQL の `updateMany` で主キーの列を書く時、`returning: true` は書いた後の主キーを返す（`DBModel` は、前は書く前の値を返していた）。
- 5 言語: MySQL で、`filter` の在るモデルの `updateMany` に `returning: true` を付けられる（これまでの生成したコードは、生成の時に断った）。返るのは、filter に当たって書いた行の鍵。
- 5 言語: MySQL の `onConflictIgnore` は、キーの重複だけを飛ばす。値の誤りなど、ほかの失敗はそのまま失敗になる。複数行の `returning: true` は、書けた行だけを返す。 重複があるときは、重なる行を調べる文が 3 つ増え、そのぶん時間がかかる。
- 5 言語: 生成したコードの書き込みは、トランザクションの中で呼ぶ。外で呼ぶと、SQL を送らずに `WriteOutsideTransactionError`
  （Go・Rust は `SqlFailure` の `write_outside_transaction`）になる。`DBModel` の書き込みと同じ。
  - TypeScript: `await transaction(ctx, () => repo.create(…))`。SQLite は better-sqlite3 の `db.transaction` の中でもよい。
  - Python: `DBModel.transaction(lambda: repo.create(…))`、PHP: `DBModel::transaction(fn () => $repo::create(…))`
  - Go: `DBModel.Transaction(ctx, func(ctx context.Context) error { … })`、Rust: `DBModel::transaction(|| repo::create(…), …)`
- TypeScript: `litedbmodel/scp` から `WireValue`・`AuthoringFailure`・`AuthoringFailureCode` を公開しない。使用している場合は `behavior-contracts` から import する。
- TypeScript: まとめて渡す引数（`createMany` など）を JSON にする時の鍵の順が、渡したオブジェクトの順から宣言の順になる。ほかの 4 言語と同じ順で、DB に入る値は変わらない。
- TypeScript（SQLite）: `DBModel` の `createMany`・`updateMany` は、まとめて渡す行を、列の順の値の配列（`[[1,"a"]]`）で渡す。生成したコードは、列の名前の付いた形（`[{"id":1,"name":"a"}]`）のまま。ログに出る SQL と引数が、この分だけ違う。DB に入る値は同じ。
- Python: `SqliteDriver` に渡した接続の、トランザクションの外の書き込みは、文ごとに確定する。`with conn:` や `conn.rollback()` ではまとめて取り消さないので、
  まとめて取り消す場合と、1 件ずつ多くの行を書く場合は、`transaction()` を使う。

### Added

- Go・Python・PHP: MySQL の接続の設定に、TLS と公開鍵の指定（TypeScript の `DBConfig.mysql2` の `ssl`・`serverPublicKey`・`allowPublicKeyRetrieval` に当たる `Mysql` / `mysql`）を追加した。4 言語の TLS の指定は、既定で証明書の名前も検査する（TypeScript の既定は替わらない）。`ca`・`cert`・`key` には、Python・PHP はファイルの場所、Go・Rust（と TypeScript）は PEM の本文を渡す。
- Rust: MySQL の接続の設定に、同じ指定（`DBConfig` の `mysql`）を追加した。driver が受けられない指定（`server_public_key` など）は設定の失敗になる。指定が無ければ、今までどおり TLS を使わない。
- Go・Python・PHP・Rust: 接続の設定（`ConnectionConfig`）で組み立てる場合も、`DBModel` の設定と同じく、MySQL でない driver に `Mysql` / `mysql` を指定すると、接続を開く前に失敗する。

### Removed

- TypeScript: `litedbmodel` の入口から次の名前を削除した（替わりは下の表）: `getTransactionContext`・`getTransactionClient`・`castToBoolean`・`castToIntegerArray`・`castToNumericArray`・`castToStringArray`・`castToBooleanArray`・`castToDatetimeArray`・`getTypeCast`・`setTypeCastImpl`・`resetTypeCastImpl`・`TypeCastFunctions`・`isSqlFragment`・`isSqlTypedFragment`・`isSqlCondition`・`isAnySqlFragment`・`isSqlRaw`・`isSqlRef`・`ColumnMeta`・`getDBConfig`・`condsToRecord`・`LazyLoadingDBModel`。
- TypeScript: `StatisticsMiddleware` を削除した。件数や時間は、`execute` の hook で数える（`DBModel.use(DBModel.createMiddleware({ execute: async function (next, sql, params) { /* 数える・測る */ return next(sql, params); } }))`）。
- Rust: `LimitExceededError::new`・`LimitExceededError::check` を公開しない（2.3 系では公開していた）。上限を超えた読みの失敗は、`source()` で `LimitExceededError` を取り出す。
- Go の `WithTransactionDecidedIsolated` と Rust の `with_transaction_decided_isolated` を削除した。分離レベルは、`TransactionDecided`・`transaction_decided` に渡す `TransactionOptions` で書く。
- TypeScript: `litedbmodel/drivers` の SQL builder（`postgresSqlBuilder`・`mysqlSqlBuilder`・`sqliteSqlBuilder`）と型 `SqlBuilder` から、`buildFindByPkeys`・`buildSelectPkeys`・`supportsReturning`・`buildUpdateMany` を削除した（`postgresSqlBuilder` の `buildUpdateMany` は残る）。
- TypeScript: `litedbmodel/scp` から次の名前を削除した: `compileCreateBundle`・`compileUpdateBundle`・`compileDeleteBundle`・`compileCreateManyBundle`・`compileUpdateManyBundle`・`compileDeleteManyBundle`・`SqlBundle`・`executeTransactionAsync`・`renderTxStatement`・`TransactionPlan`・`TxStatement`・`StatementRole`・`WriteLifecyclePhase`・`TransactionResult`・`WriteExecOptions`・`compileUpdateSingle`・`compileDeleteMakeSQL`・`compileDeleteMany`・`composeMakeSQL`・`andTrailing`・`compileRelationOps`・`deriveRelationDecls`・`relationKeyTypeResolver`・`KeyTypeResolver`・`runRelationOp`・`distributeToParent`・`RELATION_KEYS_HEAD`・`RelationBatch`・`RelationDriver`・`RelationTarget`・`buildResultSet`・`readRelationContext`・`RelationContext`・`RELATION_CONTEXT`・`HydrateFactory`・`ReadOptions`・`runGuarded`・`runGuardedAsync`・`rawQuery`・`rawQueryAsync`・`schemaColumnTypeResolver`・`parseSchemaColumnTypes`・`materializeResolverFromColumnMap`・`whereClause`・`PgPoolLike`・`MysqlPoolLike`・`PgModuleLike`・`Mysql2ModuleLike`・`LEAF_TRANSPORT_SYMBOLS`・`materializeClassOrUndefined`・`failClosedMaterializeResolverFromColumnMap`・`MaterializeResolver`・`TxOptions`・`ConflictAction`・`ConnectionRegistry.distinctPools`、`Dialect` の `insertVerb`・`insertConflictClause`・`guardInsert`・`finalizePlaceholders`・`ignoreIsTrailingClause`。`litedbmodel/drivers` の型 `DriverTypeCast` の `serializeDate`、PHP の `ConnectionRegistry::distinctPools` も削除した。
- TypeScript: `litedbmodel/scp` から次の名前を削除した（替わり: 無し（内部の部品））: `AssembledSql`・`BcScalar`・`COLUMN_FAMILY_SQL_TYPE`・`ColumnTypeResolver`・`DEFAULT_UNCAST_SQL_TYPE`・`DeriveColumnsOptions`・`DialectName`・`LITEDBMODEL_MAKESQL_CATALOG`・`MAKESQL`・`MYSQL`・`MakeSQL`・`MakeSQLDialect`・`MakeSQLSelectDesc`・`MaterializeClass`・`ModelColumns`・`PG_ARRAY_CAST_TOKEN`・`POSTGRES`・`PgTypesLike`・`RawResult`・`RelationCompileBase`・`RelationDecl`・`RelationKind`・`RelationOp`・`RelationSelection`・`SQLITE`・`SqlExecutor`・`SqlExecutorSync`・`SqlParam`・`TxOp`・`assembleMakeSQL`・`builderFor`・`columnSqlType`・`columnTypeResolverFromColumnMap`・`compileCompositeKeyLimited`・`compileCompositeKeyStaticUnlimited`・`compileCompositeKeyUnlimited`・`compileInsertMakeSQL`・`compileInsertMany`・`compileRelationOp`・`compileSelectMakeSQL`・`compileSingleKeyLimited`・`compileSingleKeyUnlimited`・`compileUpdateMany`・`compileWhere`・`deriveModelColumns`・`dialectFor`・`formatterFor`・`inferPgArrayType`・`isMakeSQL`・`makeSqlCatalogEntry`・`makeSqlHandler`・`makeSqlHandlerSync`・`mapSqliteError`・`materializeCell`・`modelColumnResolver`・`mysqlPkHint`・`nestedMakeSQL`・`noCastFormatter`・`opt`・`pgCastFormatter`・`pluck`・`prepareSql`・`relationDeclOf`・`renderPlaceholders`・`renderPorts`・`resolvePgArrayCast`・`sessionResetStatements`・`sessionStatements`・`sleep`・`sqlTypeToBcScalar`・`sqlTypeToMaterializeClass`・`stripMysqlPkHint`・`tableNameOf`・`toDollarPlaceholders`。
- TypeScript: `litedbmodel/scp` から次の名前を削除した（替わり: `@behavior` のメソッドに書き替え、`generateBehaviors` で生成し直す）: `ComparePredicate`・`ComparisonOp`・`CorrelationTerm`・`CreateEndpoint`・`CreateManyEndpoint`・`DeleteEndpoint`・`DeleteManyEndpoint`・`DynamicWhereFrag`・`DynamicWherePlan`・`EmitResult`・`EmitSpec`・`EmittedEndpoint`・`ExistsPredicate`・`InPredicate`・`NullPredicate`・`PageBound`・`Predicate`・`QueryView`・`ReadEndpoint`・`Registry`・`SubqueryPredicate`・`TupleInPredicate`・`TxExpr`・`UpdateEndpoint`・`UpdateManyEndpoint`・`ValueBinding`・`assembleDynamicWhere`・`register`。
- TypeScript: `litedbmodel/scp` から次の名前を削除した（替わり: 接続は `DBModel.setConfig`）: `ConnectionRegistry`・`ConnectionRegistryBuilder`・`DEFAULT_CONNECTION`・`ReaderWriterPools`・`ResolvedConnectionConfig`・`WriterStickyClock`・`configuredPool`・`connectionForDriver`・`currentRegistry`・`refsConnection`・`resolveConnectionConfig`・`resolvePool`・`singlePoolPair`。
- TypeScript: `litedbmodel/scp` から次の名前を削除した（替わり: `litedbmodel` の入口から読み込む）: `LimitConfig`・`Logger`・`MiddlewareConfig`・`WriteInReadOnlyContextError`・`dbCast`・`dbCastIn`。
- TypeScript: `litedbmodel/scp` から次の名前を削除した（替わり: `DBModel.createMiddleware`・`DBModel.use`）: `LogEntry`・`LoggerOptions`・`MethodHook`・`MethodHookFn`・`MethodKind`・`MethodNext`・`MiddlewareChain`・`MiddlewareDescriptor`・`MiddlewareHandle`・`MiddlewareStackSource`・`SeamNext`・`SqlHook`・`SqlNext`・`activeSqlMiddlewares`・`clearMiddlewares`・`runMethod`。
- TypeScript: `litedbmodel/scp` から次の名前を削除した（替わり: `DBModel.transaction`（指定は `TransactionOptions`））: `ResolvedTxOptions`・`beginStatements`・`isInTransaction`・`isRetryableTxError`・`isolationPhrase`・`resolveTxOptions`・`runInTransactionScope`・`withTransactionAsync`。
- TypeScript: `litedbmodel/scp` から次の名前を削除した（替わり: DBModel の設定の `findHardLimit`・`hasManyHardLimit`）: `assertFindHardLimit`・`getLimitConfig`・`resetLimitConfig`・`resolveFindHardLimit`・`resolveHasManyHardLimit`・`setLimitConfig`。
- TypeScript: `litedbmodel/scp` から次の名前を削除した（替わり: `DBModel.execute`・`query`・`withWriter`・`transaction`）: `checkWriteAllowed`・`compileWriteNode`・`executeAsync`・`executeSQL`・`executeSQLAsync`・`executeSafe`・`inWriterScope`・`isReadOnly`・`rawExecute`・`rawExecuteAsync`・`readerWriterPair`・`run`・`runAsync`・`withReadOnly`・`withWriter`。
- Python: `litedbmodel_runtime` から次の名前を削除した（替わり: 接続は `DBModel.set_config`）: `ConfiguredPool`・`Connection`・`ConnectionPool`・`ConnectionRegistry`・`ConnectionRegistryBuilder`・`DEFAULT_CONNECTION`・`PoolConnection`・`RawConnectionPool`・`ReaderWriterPools`・`Registry`・`ResolvedConnectionConfig`・`WriterStickyClock`・`configured_pool`・`current_registry`・`resolve_connection_config`・`resolve_pool`・`single_pool_pair`。
- Python: `litedbmodel_runtime` から次の名前を削除した（替わり: `create_middleware`・`use`）: `METHOD_KINDS`・`MethodKind`・`MiddlewareChain`・`MiddlewareConfig`・`SqlHook`・`active_sql_middlewares`・`register_middleware`。
- Python: `litedbmodel_runtime` から次の名前を削除した（替わり: 無し（内部の部品））: `MYSQL`・`POSTGRES`・`PreparedStatement`・`READ_INTENT`・`SQLITE`・`StatementIntent`・`WRITE_INTENT`・`as_context`・`check_write_allowed`・`check_write_allowed_ambient`・`current_context`・`dialect_for`・`group_children`・`map_sqlite_error`・`pluck_keys`・`register`・`render_placeholders`・`session_reset_statements`・`session_statements`・`to_dollar_placeholders`。
- Python: `litedbmodel_runtime` から次の名前を削除した（替わり: `DBModel.transaction`（指定は `TransactionOptions`））: `ambient_in_transaction`・`begin_statements`・`is_retryable_tx_error`・`isolation_prelude`・`routed_begin_tx`・`with_transaction`。
- Python: `litedbmodel_runtime` から次の名前を削除した（替わり: `DBModel.execute`・`query`・`with_writer`・`transaction`）: `ambient_read_only`・`execute_sql`・`in_writer_scope`・`reader_writer_pair`・`run`・`run_method`・`run_with_pinned_context`。
- Python: `litedbmodel_runtime` から次の名前を削除した（替わり: 無し（上限は、生成元の宣言で決まる。実行時の設定は無い））: `check_find_hard_limit`。
- PHP: 公開のクラスと名前から次の名前を削除した（替わり: 接続は `DBModel::setConfig`）: `ConnectionRegistry::fromDefault`・`ConnectionRegistry::singleDefault`・`ReaderWriterPools::__construct`・`WriterStickyClock`・`WriterStickyClock::__construct`・`WriterStickyClock::isSticky`・`WriterStickyClock::mark`・`WriterStickyClock::reset`。
- PHP: 公開のクラスと名前から次の名前を削除した（替わり: 無し（内部の部品））: `Dialect::forName`・`Dialect::orderByNulls`・`Dialect::toDollarPlaceholders`・`Grouping::attachToParent`・`Grouping::dedupeKeyTuples`・`Grouping::groupByKey`・`Grouping::keyIdentity`・`Leaves::groupChildren`・`Leaves::pluckKeys`・`MysqlLivePdo`・`MysqlLivePdo::prepare`・`MysqlReselect`・`MysqlReselect::__construct`・`MysqlReturning::bind`・`MysqlReturning::build`・`MysqlReturning::checkRecovered`・`MysqlReturning::keyedSelectSql`・`MysqlReturning::stripPkHint`・`MysqlReturning::writtenRowCount`・`MysqlReturningStatement`・`MysqlReturningStatement::fetchAll`・`PreparedStatements::for`・`ReselectBind`・`ReselectBind::__construct`・`RetryClassifierFlags`・`StaticBundle::resolvePgArrayCast`・`ConfiguredPdoPool`・`ConfiguredPdoPool::__construct`・`ConfiguredPdoPool::acquire`・`ConfiguredPdoPool::backingDriver`・`ConfiguredPdoPool::driver`・`ConfiguredPdoPool::release`・`PdoConnection`・`PdoConnection::__construct`・`PdoConnection::control`・`PdoConnection::pdo`・`PdoConnection::run`・`PlainPdoPool::__construct`・`RoutedConnection::__construct`。
- PHP: 公開のクラスと名前から次の名前を削除した（替わり: `createMiddleware`・`registerMiddleware`）: `MethodKind`・`MethodKind::ALL`・`MethodKind::COUNT`・`MethodKind::CREATE`・`MethodKind::CREATE_MANY`・`MethodKind::DELETE`・`MethodKind::FIND`・`MethodKind::FIND_BY_ID`・`MethodKind::FIND_ONE`・`MethodKind::QUERY`・`MethodKind::UPDATE_MANY`。
- Go: `litedbmodel_runtime` から次の名前を削除した（替わり: `DBModel.Transaction`（指定は `TransactionOptions`））: `BeginStatements`・`IsRetryableTxError`・`TransactionClosed`・`TxDB`・`WithTransaction`・`WriteOutsideTransaction`。
- Go: `litedbmodel_runtime` から次の名前を削除した（替わり: 無し（上限は、生成元の宣言で決まる。実行時の設定は無い））: `CheckFindHardLimit`。
- Go: `litedbmodel_runtime` から次の名前を削除した（替わり: `DBModel.Execute`・`Query`・`WithWriter`・`Transaction`）: `CheckWriteAllowed`・`ExecuteSQL`・`ExecutionContext.InWriterScope`・`WriteInReadOnly`・`WriteIntent`。
- Go: `litedbmodel_runtime` から次の名前を削除した（替わり: 無し（内部の部品））: `CloseDBStmtCache`・`ContextForDB`・`ContextForDBWith`・`DefaultSqliteBusyTimeoutMillis`・`DefaultSqliteJournalMode`・`DefaultSqliteSynchronous`・`DialectFor`・`ExecutionContext.DB`・`GroupChildren`・`PluckKeys`・`ReadIntent`・`SessionResetStatements`・`SessionStatements`・`StatementIntent`。
- Go: `litedbmodel_runtime` から次の名前を削除した（替わり: 接続は `DBModel.SetConfig`）: `ConfiguredPool`・`Connection`・`ConnectionRegistry.Names`・`ConnectionRegistry.PairFor`・`ConnectionRegistryBuilder`・`ConnectionRegistryBuilder.Add`・`ConnectionRegistryBuilder.Build`・`ContextForRouting`・`DefaultConnection`・`DefaultPoolSize`・`ExecutionContext.ConnectionFor`・`ExecutionContext.Routing`・`ExecutionContext.WithTxConnection`・`NewConnectionRegistry`・`NewConnectionRegistryBuilder`・`NewWriterStickyClock`・`PooledConn`・`ReaderWriterPair`・`ReaderWriterPools`・`Registry`・`RegistryFromDefault`・`ResolveConnectionConfig`・`SingleDefaultRegistry`・`SinglePoolPair`・`StickyOptions`・`StickyScope`・`WriterStickyClock`・`WriterStickyClock.IsSticky`・`WriterStickyClock.Mark`。
- Go: `litedbmodel_runtime` から次の名前を削除した（替わり: `NewMiddleware`・`RegisterMiddleware`）: `MiddlewareChain`・`MiddlewareChain.IsEmpty`・`NewMiddlewareChain`。
- Go: `litedbmodel_runtime` から次の名前を削除した（替わり: 無し（生成コードの内部。生成し直す））: `BoolProbe`・`FloatProbe`・`IntProbe`・`ListProbe`・`ProbeBoolOf`・`ProbeFloatOf`・`ProbeIntOf`・`ProbeListOf`・`ProbeRowOf`・`ProbeStringOf`・`RowProbe`・`StringProbe`・`WireBool`・`WireField`・`WireFloat`・`WireInt`・`WireList`・`WireList.ElemBool`・`WireList.ElemFloat`・`WireList.ElemInt`・`WireList.ElemList`・`WireList.ElemRow`・`WireList.ElemString`・`WireList.ElemValue`・`WireList.Items`・`WireListOf`・`WireNull`・`WireRow`・`WireRow.Entries`・`WireRow.ProbeBool`・`WireRow.ProbeBoolAt`・`WireRow.ProbeFloat`・`WireRow.ProbeFloatAt`・`WireRow.ProbeInt`・`WireRow.ProbeIntAt`・`WireRow.ProbeList`・`WireRow.ProbeListAt`・`WireRow.ProbeRow`・`WireRow.ProbeRowAt`・`WireRow.ProbeString`・`WireRow.ProbeStringAt`・`WireRow.ProbeValue`・`WireRow.ProbeValueAt`・`WireRowOf`・`WireRowOfFields`・`WireStr`・`WireValue.ArrayOrNil`・`WireValue.AsBool`・`WireValue.AsFloat`・`WireValue.AsInt`・`WireValue.AsList`・`WireValue.AsRow`・`WireValue.AsString`・`WireValue.BoolOrNil`・`WireValue.FloatOrNil`・`WireValue.IntOrNil`・`WireValue.IsNull`・`WireValue.StringOrNil`・`WireValue.WireType`。
- Rust: `litedbmodel_runtime` クレートから次の名前を削除した（替わり: 無し（内部の部品））: `BehaviorError::detail`・`BehaviorError::with_detail`・`Clock`・`ConfiguredDriver`・`ConfiguredDriver::session`・`Dialect::finalize_placeholders`・`Dialect::order_by_nulls`・`KeyIdentity`・`ManualClock`・`ManualClock::advance`・`MysqlDriver::exec_ddl`・`PG_ARRAY_CAST_TOKEN`・`PostgresDriver::exec_ddl`・`RuntimeError`・`RuntimeError::as_limit`・`SystemClock`・`active_sql_empty`・`compact_value`・`count_parent_keys`・`dialect_for`・`driver`・`finalize_sql`・`group_children`・`pluck_keys`・`re_error_to_sql_failure`・`render_placeholders`・`resolve_key_indices`・`resolve_pg_array_cast`・`session_reset_statements`・`session_statements`・`to_dollar_placeholders`・`dialect`・`grouping`・`sql_render`・`value_codec`。
- Rust: `litedbmodel_runtime` クレートから次の名前を削除した（替わり: 接続は `DBModel::set_config`）: `ExecutionContext::mark_sticky`・`RoutingConfig::single`・`RoutingHandle::routing`・`SessionConnection`・`StickyOptions`・`WriterStickyClock`・`WriterStickyClock::disabled`・`WriterStickyClock::is_sticky`・`WriterStickyClock::mark`・`resolve_pool`。
- Rust: `litedbmodel_runtime` クレートから次の名前を削除した（替わり: 無し（生成コードの内部。生成し直す））: `Probe`・`WireRow::take_at`・`WireValue::array_or_none`・`WireValue::bool_or_none`・`WireValue::float_or_none`・`WireValue::int_or_none`・`WireValue::string_or_none`・`WireValue::wire_type`・`probe_bool_at`・`probe_float_at`・`probe_int_at`・`probe_list_at`・`probe_row_at`・`probe_string_at`。
- Rust: `litedbmodel_runtime` クレートから次の名前を削除した（替わり: `DBModel::transaction`（指定は `TransactionOptions`））: `begin_statements`。
- Rust: `litedbmodel_runtime` クレートから次の名前を削除した（替わり: 無し（上限は、生成元の宣言で決まる。実行時の設定は無い））: `check_find_hard_limit`。
- Rust: `litedbmodel_runtime` クレートから次の名前を削除した（替わり: module の path でなく、クレートの根から読み込む）: `connection_routing`・`leaves`・`livedb`・`tx_options`・`wire`。
- Rust: `litedbmodel_runtime` クレートから次の名前を削除した（替わり: `DBModel::execute`・`query`・`with_writer`・`transaction`）: `seam_execute`・`seam_run`。
- TypeScript: `DBModel.getQueryParams` と、`litedbmodel/scp` の `Db.executeSQL`・`Db.pluck`・`Db.group`・`RoutingConfig.sticky`・`PooledAsyncContext.stickyClock` を削除した。

### Fixed

- TypeScript と、生成したコード（PostgreSQL）: `BIT(n)` の列を `@column.bigint()` と宣言して読むと、ビットの文字を 10 進の数として読んでいた（値 5 が 101 になる。Go・Python・Rust の生成したコードも同じで、PHP は失敗する場合があった）。ビットの表す数で読み、`BIT(1)` を `@column.boolean()` と宣言すれば、1 を真、0 を偽で読む。`@column.text()`・`@column.decimal()` の列と、自分で書いた SQL の行は、ビットの文字のまま。`VARBIT` の列とビットの配列を、数・真偽値か、その一覧と宣言した時は、読むと失敗する（これまでは違う数を返していた）。書く時と条件に使う時は、`@column.text()` で宣言し、ビットの文字を渡す。
- TypeScript と、生成したコード（PostgreSQL）: `JSON` 型の列（`JSONB` でない）を `@column.json()` で宣言し、`updateMany` で一部の行だけその列を `SKIP` で省くと、`CASE/WHEN could not convert type json to jsonb` で失敗していた。省いた行の文書は、書いた文字のまま残る。
- 5 言語: 2 列以上の列の組の一覧の条件と `join` を一緒に使い、JOIN した表に同じ名前の列が在ると、列があいまいで失敗していたのを修正した。`DBModel` では条件の全部で、生成したコードでは、鍵を直に書いた条件と、モデルの既定の条件（`filter`）で起きていた。`tableName` を指定した読みは、これまでどおり、列を名前だけで書く。
- 5 言語（MySQL・SQLite）: 上限（`limit`）の付いた関連は、相手の表に `_rn` という列が在っても、正しい行を返す。これまでは、文の中で付ける番号の名前と重なり、SQLite では違う行を返し、MySQL では失敗した。
- 5 言語: 生成したコードの `find`・`findOne` で、2 列以上の列の組の一覧の条件と、`tableName`（別名など、モデルと違う名前）を一緒に渡すと、列が見つからない失敗になっていたのを修正した。
- TypeScript と、生成したコード: JOIN した表のモデルの列を条件に書いた時（例: `[Line.price, 一覧]`、列の関数 `{ ...Line.due.eq(date) }`、複合の鍵 `[[Order.id, Line.ref], 組]`）、値をその表の列の型で比べる。これまでは、複合の鍵が PostgreSQL で失敗した。
- TypeScript（MySQL）: `DECIMAL` の列の条件に、文字の値を 2 つ以上並べた一覧（`[列, ['0.1', '5']]`）を渡すと、桁の多い値の行に、近い値でも当たっていた（`0.1` で `0.10000000000000001` の行にも当たる）のを、同じ値の行だけに当たるようにした。JOIN した表の列は、モデルの列で書く（`[Line.price, 一覧]`）。
- Go・Python・PHP・Rust: 設定の `logger` は、DB に送った文を出す（TypeScript と同じ）。これまでは middleware の外側に置いていたので、middleware が文を書き替えると書き替える前の文を出し、`COMMIT` を渡さない時は、送っていない `COMMIT` を出して `ROLLBACK` を出さなかった。このため、ログに出る所要時間は middleware の時間を含まず、middleware が DB に送らずに答えた文は出ない（どちらも TypeScript と同じ）
- Python・Rust: SQLite が自分で戻したトランザクション（`ON CONFLICT ROLLBACK` など）の後に、接続を捨てない。メモリ上のデータベースは内容を失っていた。
- 5 言語（SQLite）: ロックを求めた読み（`forUpdate`・`forShare`、TypeScript の `reload(true)`）が使えるようになった。これまでは構文の誤りで失敗していた。トランザクションの中では、終わるまで、ほかの接続の書き込みがデータベース全体で待つ。同じトランザクションで先に読みをした後にロックを求めると、ほかの接続が書いている時や書いた後は、待たずに失敗する。ロックを求める読みを最初に書く。
- Python（SQLite）: 上の、待たずに断られた失敗（`SQLITE_BUSY_SNAPSHOT`）などの混み合いの失敗の種類を、`driver_error` でなく `retryable` にした（ほかの言語と同じ）。
- TypeScript: MySQL の型を宣言しない列へ、1 行の `create`・`update` で一覧やオブジェクトを書くと、`[object Object]` などでなく、`createMany` と同じ JSON の文字になる（middleware の有無とも）。
- TypeScript: MySQL で middleware を登録している時も、リクエストの中で `closeAllPools()` を呼んだ後に接続を待つ時間は、設定の `timeout` までになる（PostgreSQL と、登録していない時と同じ）。
- Rust: SQLite の一覧の条件と一括の書き込みで、64 ビットの整数の範囲を超える値の小数が、別の整数の値に替わる不具合を修正した。小数のまま送り、ほかの 4 言語と同じ結果になる。
- TypeScript: SQLite のトランザクションの中で失敗した文も、設定の `logger` の `error` に渡す（トランザクションの外、PostgreSQL・MySQL、ほかの 4 言語と同じ）。
- TypeScript: 条件の一覧に `or()` を 2 つ以上並べ、2 つ目以後の条件が全部 `SKIP` の時に、文が構文の誤りで失敗していた。条件の残らない `or()` は、書かない時と同じ文になる。
- 5 言語: MySQL の insert id は、どの言語でも符号付きの 64 bit の整数として返す。
- Python: トランザクションの終わりの待ち合わせに signal の例外が入っても、鍵を残さないようにした。
- Rust: PostgreSQL の列を型を宣言せずに読む時（生の SQL など）、`inet`・`cidr`・`macaddr`・`interval`・`bit`・`hstore`・範囲型を、サーバが書くのと同じ文字で読み、`bytea` を base64 で読むようにした。
- Go・Python・PHP: PostgreSQL の `bytea` の列を型を宣言せずに読む時（生の SQL など）、base64 の文字で読むようにした。
- 2.0〜2.3.12 の PostgreSQL・MySQL で、書き込みがトランザクションの外に出る事があった。直した版に上げる。
- TypeScript: トランザクションの間は、始めた時の接続で全部の文を流すようにした。
- PHP: 利用者が開いた `\PDO` でも、PostgreSQL の SQL の引数が渡り、失敗はエラーの設定に関わらず例外になる。SQLite で、値が引数より少ない時は失敗する。
- PHP・Python: PostgreSQL の `$N` が順に並んでいない SQL には、番号のとおりに値を渡す。
- PHP: PostgreSQL の `$$…$$` の中と、`'\'` の後の文字列の `?` は、文字として扱う。
- Python: SQLite で `WITH` で始まる書き込みは、件数を返す。接続の `row_factory` の指定に関わらず、行を読む。
- Python: PostgreSQL で、行を返さない `WITH` で始まる書き込みを実行しても、例外にならない。
- Go・Python・PHP・Rust（再生成後）: PostgreSQL で、文字の列（`text()`。`CHAR`・`VARCHAR`・`TEXT`・`ENUM`）の条件に渡した整数・小数・真偽値を、`DBModel` と同じ文字にして送る（`7`・`0.1`・`1e+21`・`true`）。これまで Go・Python・Rust では、値の型によって失敗した。PHP では、`1e15` 以上か `1e-4` より小さい小数と真偽値を、別の書き方の文字で送った。
- Python: SQLite で、トランザクションの開始の直後に割り込みなどの例外が来ても、トランザクションを開いたまま残さない。
- Go・Python・PHP・Rust: トランザクションを再試行するかは、DB の失敗の番号で決める（失敗の文に番号が含まれるだけでは再試行しない）。
- MySQL: 主キーを渡した 2 件以上の `createMany` で `returning: true` を使える。
- MySQL の `createMany`・`returning: true` で、採番の列に 0・null・番号が混ざった時、書いた全部の行の鍵が渡した順に返る（生成したコードは再生成後）。
- TypeScript: SQLite で、バイト列（`Buffer`・`Uint8Array`）の値を BLOB として渡す。
- TypeScript: バイト列を、`updateMany` の値と鍵、複合キーの一覧、関連の鍵に使える。
- Go・PHP: 利用者が開いた普通の MySQL の接続でも、生成した `returning` の書き込みが動く。
- SQLite: 値の数が 32,766 個を超える `createMany` を実行できる（大きさが 1e115 を超えるか 1e-80 に満たない数を含む時を除く）。
- Rust: MySQL の `raw_execute` で、`SAVEPOINT` と `RELEASE SAVEPOINT` を実行できる。

- Python: PostgreSQL・MySQL の列は、宣言した型の値を返し、ほかの言語と同じ値になる。
  - `DECIMAL`・`NUMERIC` の列は、小数部の有無にかかわらず文字列を返す。
  - PostgreSQL の `JSON`・`JSONB` の列は、JSON の文字列を返す。
  - PostgreSQL の配列の列は、配列を返す。
  - PostgreSQL の `TIMESTAMP`・`TIME` の秒の小数は、末尾に `0` を付けない。MySQL の `TIME` の時は 2 桁以上で返す（24 時間以上も `1 day, …` の形にしない）。

- TypeScript: PostgreSQL・MySQL で、`DBModel` のトランザクションの接続を、設定ごとに 1 つにそろえた。
- TypeScript: `DBModel` のトランザクションの外の読み取りは、接続の失敗の後に 1 回だけ送り直す
  （`DBModel.use()` の middleware の有無に依らない）。コメントは空白として読む。関数を呼ぶ `SELECT`、2 つの文を並べた文、`/*!` を含む文、
  コメントの範囲が文だけからは決まらず `(` を含む文（`#` と `(` を含む文など）は送り直さない。
- TypeScript: MySQL でも、使われていない接続を `idleTimeoutMillis`（指定しない時は 10000）で閉じる。閉じたくない時は、0 を指定する。
- TypeScript: MySQL で `DBModel.use()` の middleware を使う時も、`queryTimeout` を適用する。
- TypeScript: MySQL で、閉じた接続に送った文の失敗を、接続の失敗として扱う。
- PHP（PostgreSQL、`keepAlive`）: 接続の設定（`searchPath`・`queryTimeout`・`charset`）を、接続を開く時に入れ、設定の違う接続どうしを分けるようにした。`keepAlive` を使っている場合は、この版への更新を勧める。
- PHP（MySQL）: `keepAlive` を使うと接続に失敗していたのを修正した。`queryTimeout`・`charset` の違う設定は、別の接続を使う。
- PHP: PostgreSQL の `no connection to the server` を接続の失敗として扱い、次の `transaction()` は接続し直す。
- 5 言語: 生成した関数は、MySQL・SQLite の `BOOLEAN` の列を真偽値で、SQLite の `DECIMAL`・`NUMERIC` の列を文字列で返す。
- Rust: PostgreSQL の `NUMERIC`・`TIME`・`JSON`・`JSONB`・列挙型・配列の列と、MySQL の `TIME`・`JSON` の列は、宣言した型の値を返す。
- Go・Rust: PostgreSQL の `REAL` の列の `1.1` は、`1.1` を返す。
- Go・Python・PHP・Rust（再生成後）: 生成したコードは、配列の列（`@column.stringArray()` など）を、3 つの DB とも配列で返す（これまでは読む時に失敗した）。`numericArray()` の要素は小数の数で、`numericArray()`・`booleanArray()`・`datetimeArray()` の要素は null を持てる型になる（TypeScript と同じ）。
- 5 言語（再生成後）: 配列の列に書くメソッドを生成できる（これまでは生成の時に失敗した）。SQLite・MySQL では、`DBModel` と同じ JSON の配列で保存する。
- TypeScript（再生成後）: 生成したコードは、配列の列を 3 つの DB とも `find()` と同じ値で返す（これまで、`numericArray()` の列・null の要素を持つ配列・SQLite の配列の列・PostgreSQL の `datetimeArray()` の列は、読む時に失敗した）。
- Rust: PostgreSQL の `NUMERIC`・`TIME`・`JSONB` の列は、書き込みと検索に使える。
- Rust: PostgreSQL の列の型を `INT` から `BIGINT` に替えるなど、列が受け取れる値が増えた後に、同じ接続で前に使った文が、新しく入る値で失敗し続けない。
- PHP: 引数の `false` は、偽の値として送る。
- Python: PostgreSQL の `REAL` の列は、小数で検索すると一致する行を返す。
- Go・Rust: MySQL の `FLOAT` の列は数値を返し、`1.1` は `1.1` になる。
- TypeScript: 生成したコードを読み込んだ `@behavior` のメソッドは、`JSON`・`JSONB` の列を、`find()` と同じ解析した値で返す。
- TypeScript: SQLite の真偽値の引数は、`1`・`0` で送る。
- 5 言語（再生成後）: PostgreSQL の生成したコードは、キーの列とまとめて書く列の値を、宣言した型（`UUID`・`NUMERIC`・`CHAR(n)`・`JSONB` など）で渡す。まとめて書く `CHAR` の列の値は `text` で渡し、末尾の空白を保つ。
- PostgreSQL（生成したコード、再生成後）: `CHAR` と宣言した鍵は、末尾の空白を区別しない。`TEXT`・`VARCHAR` の列は、その型で宣言する。
- TypeScript: PostgreSQL の `DBModel` の `updateMany` は、`JSONB` の列と配列の列をキーにできる。
- TypeScript: `DBModel` の関連で読んだ行は、同じモデルの `find()` で読んだ行と同じ列を持つ。
- TypeScript: 表の名前に別名か schema を付けたモデル（`schema.t AS x`）で、関連と複数のキーの `findById` を使える。
- 5 言語: PostgreSQL の生成したコードの複合キーの関連は、親か途中の段が 0 行の時、空の結果を返す。
- 5 言語: PostgreSQL で、列の型を宣言していない `= ANY(?)` に空の配列を渡すと、0 行を返す（`@behavior` のメソッドを自身で記述して、関連や `IN` の検索をする場合。型を宣言したモデルから生成したコードの SQL には、型の指定が付く）。
- Rust: 名前付きの DB に送る SQL のプレースホルダは、その DB の方言になる。
- Go（PostgreSQL）: `REAL`・`REAL[]` に、`float32` に入らない数（約 ±3.4e38 を超える数と、0 に丸まる小さい数）を渡すと、エラーなく無限大や 0 になっていたのを修正した。DB の失敗になる。条件の値も同じで、無限大の行には当たらない。
- 5 言語: DB は同じと見るが書き方の違う鍵の関連で、行が付かない事があったのを修正した。桁数の違う `DECIMAL`（`1.5` と `1.50`）と MySQL の日時、大文字と小文字の違う MySQL の UUID、MySQL の照合順序や PostgreSQL の `CHAR` の終わりの空白で同じと見る文字。Go・Python・PHP・Rust では、1 行だけを読んだ時は付き、何行かをまとめて読むと付かなかった。
- 生成したコード: 2 列以上の鍵の一覧に、`null` を許す日時の欄（MySQL）かバイト列の欄（MySQL・SQLite）が在ると、生成が失敗していたのを修正した。`null` を含む鍵は、どの行にも当たらない。
- 生成したコード: 関連の先のモデルに `@model` の `order`・`group` が在ると、関連の読みでも効く（`limit` を書いた関連には効かない。関連に `order` を書いた時は、並びだけがその `order` になる）。これまでは `DBModel` だけで効き、生成したコードでは、並びが付かず、まとめも行われなかった。
- 生成したコード: `@column.passthrough()` のバイト列の列（`BYTEA`・`BLOB`）を鍵にした関連で、行が返らなかったのを修正した。プロパティの型が `Uint8Array` の時に、鍵をバイト列として比べる。型が `unknown`・`any` の列を鍵にした関連は、値の種類が分からないので、生成が失敗する。バイト列は `token?: Uint8Array`、ほかの値は `kind?: string` のように、プロパティの型を書く。列の宣言（`@column.passthrough()`）は替えなくてよい。
- 生成したコード: SQLite の `create`・`createMany` で、値に `dbImmediate('DEFAULT')` を渡すと構文の誤りになっていたのを修正した。列を書かずに、DB の既定値が入る。全部の値が `dbImmediate('DEFAULT')` の時は、SQLite では生成が失敗するので、1 つの列に値を渡す。
- 5 言語: MySQL の一括の書き込みと、一覧の条件、2 列以上の鍵（関連を含む）で、小数の最後の桁が変わり、在る行が見つからない事があったのを修正した。NaN・無限大は、失敗になる（TypeScript は列の名前を添える。これまでは NULL を書く事があった）。
- TypeScript（MySQL の `DBModel`）: 一覧（`[列, [値, …]]`・`IN (?)`・`dbIn`・2 列以上の鍵・`updateMany()` の鍵・`findById()`）は、1 つずつの `=` と同じ行に当たる。次の時に、値の違う行にも当たる事が在ったのを修正した。
  - `BIGINT` の列を `text()` で宣言し、16 桁以上の数を文字で渡した時（2.3.16 では、列に索引の無い時）。
  - `?` が 2 つ以上の条件の中の `IN (?)` と、文字と数を混ぜた `BETWEEN ? AND ?` に、16 桁以上の数を文字で渡した時。整数か小数の列の `BETWEEN ? AND ?` では、文字と混ぜて、16 桁以上の数を数で渡した時も。`DECIMAL` の列の `BETWEEN ? AND ?` は、桁の数に関わらない。`BETWEEN` は、`(列 >= ? AND 列 <= ?)` の形で送る。
  - `DECIMAL` の列の一覧に、小数が 31 桁以上の値を渡した時。40 桁の値と小数を持つ値を 1 つの一覧に混ぜた時は、行が見つからなかった。
  - 文字で書いた条件の `(a, b) IN ((?, ?))` に組が 1 つだけの時と、条件の中の副問い合わせの `WHERE` などの直後に書いた一覧に、16 桁以上の数の文字や小数を渡した時。
- 5 言語（生成したコードは再生成後）: MySQL で、`decimal()` の列の一覧と `updateMany()` の鍵に、小数が 31 桁以上の値（`1e-31` など）を渡すと、値が 0 の行に当たる不具合を修正した。`decimal()` で宣言した列が、DB では文字の列（`VARCHAR` など）の時も、`['001', '2']` は `'001'` と `'2'` の行だけに当たる（生成したコードは、2.3.16 では `'1'`・`'1.0'` の行にも当たる）。
- Go: MySQL で、自身で書いた `DELETE … RETURNING` が、行の多い時（200 行など）に、文字の値をほかの行の値で返す不具合を修正した。
  2.3.16 以前で、MySQL の `FLOAT`・`DOUBLE` の列に桁の多い小数を一括で書いていた場合は、保存されている値が元のデータと同じかを確かめる。
- Rust: PostgreSQL で、小数（`f64`）を `NUMERIC` の列に書く時や、小数の一覧・関連の鍵で行を探す時に、16 桁目から後が丸められ、保存される値が変わる事や、在る行が見つからない事があったのを修正した。NaN は、これまで失敗したが、`numeric` の NaN として書く。無限大は、これまでどおり失敗する。
  2.3.17 以前の Rust で、`NUMERIC` の列に 16 桁以上の小数を `f64` で書いていた場合は、保存されている値が元のデータと同じかを確かめる。
- Python: MySQL の一括の書き込みで、64 bit を超える整数が失敗するか、別の値になったのを修正した。
- PHP: 1 件ずつの書き込みと条件の小数が、14 桁に丸められていたのを修正した（3 つの DB）。
- PHP: 小数の列を鍵にした関連で、14 桁目より後だけが違う 2 つの鍵を同じ鍵と見て、別の親に子を付けることがあった（`0.3` と `0.30000000000000004` など）。元の値に戻る桁で比べる。整数・文字など、ほかの型の鍵の比べは変わらない。
- MySQL: 一括の書き込みで、64 bit を超える数と `DECIMAL(65,30)` に収まらない小数が、失敗するか、NULL や違う値になったのを修正した。
- MySQL（生成し直した後）: 生成した `createMany` で、整数と宣言した `BIT` の列に数字の文字コードが入るのと、`updateMany` で `DECIMAL` の列の大きい値が NULL になるのを修正した。
- MySQL: 整数・真偽・float と宣言した列に、数でない文字列（`'abc'`・空の文字列など）を `updateMany`（生成し直した後は、生成した `createMany`・一括の upsert も）で書くと、失敗せずに NULL や 0 が入るのを修正した。失敗の文は `Invalid JSON value for CAST …`（エラー番号 3156）になる。
- PHP: MySQL で、表の列の順か名前を替えた後に、同じ接続で同じ `SELECT *` を実行すると、値を前の列名で返していたのを修正した。
- PHP: MySQL の `BIT` の列に `false` を書くと、失敗するか違う値が入ったのを修正した。書く位置（「更新の前に確認する変更」に記載）の `false` は整数の 0 で送る。手で書いた SQL の条件の中の `false` は、文字の `'0'` のまま送る。
- PHP の生成コード（MySQL）: 索引の在る `BIT(n)` の列（`BIT(8)` など）を `bigint()` と宣言し、`=` の条件に整数を渡すと、エラーにならずに違う行を読む場合があったのを修正した（`1` を探すと `49` の行）。`BIT(1)` を `boolean()` と宣言した列の `=` は、行を返さなかった。どちらも 2.3.17 で起きる。この形を使っている場合は、この版に更新する。手で書いた SQL の条件では、`CAST(? AS UNSIGNED)` と書く。
- Rust: 範囲の外の値は失敗にする（i64 の範囲の外の整数の値の float を、JSON の引数・文書にする時。MySQL の条件の一覧は、値ごとの引数で渡すので、失敗しない）。
- Rust: `tokio` の下限を 1.54.1 に上げる（`tokio::time::Interval` の競合の修正、GHSA-5wjr-9356-4wc8 を含む版）。
- 5 言語: 値の変換の失敗の文に、受け取った値を含めないようにした。文は、期待した型と届いた型、分かる場合は列の名前を示す。値を確かめる時は、`DBModel.execute` などの SQL で列を読む。
- TypeScript: `Date` の値を鍵にした関連は、ミリ秒まで区別して、親ごとに自分の行を返すようにした。
- Go: 利用者が始めた `*sql.Tx` で実行する文にも、context を渡すようにした。
- Go: 書き込んだ行の数を取得できない時は、0 行とせずに、失敗を返すようにした。
- Python・PHP: MySQL の書き込みのトランザクションの取り消し（`ROLLBACK`）に失敗した時も、書き込みの失敗を返すようにした。
- TypeScript・Python・PHP: 接続の設定の `close` は、全部の pool を閉じた後に、閉じる時の最初の失敗を返すようにした。
- TypeScript: `closeAllPools()` は、1 つの pool を閉じるのに失敗しても残りを閉じて、最初の失敗を返すようにした。
- Go（PostgreSQL）・Python・PHP・Rust: 使っていない間に切れた接続の後の要求は、別の接続で成功する。Rust と PHP の MySQL を除き、接続を使う前に、サーバに何も送らずに切れたかを見る。PHP の `keepAlive` で要求の後も残る接続は、次の要求が接続を開く時に見る。1 つの PHP のスクリプトの中で要求の範囲を続けて開く時と、Rust の MySQL は、範囲の最初の文で分かる。トランザクションの始まりと、関数を呼ばない読み（`COUNT` は呼んでよい）は、切れていたら別の接続で 1 回だけ送り直す。ほかの文は送り直さない。Rust は、接続を 1 秒以上使っていない時だけ、送る前に 1 往復で確かめる。
- MySQL が、使われていない接続を閉じた時の失敗（4031）を、接続の失敗として扱う（5 言語）。
- Go・Python・PHP・Rust: 別の DB のトランザクションの中でも、その DB のトランザクションを開けるようにした。
- Go（PostgreSQL）: `DBModel.Execute`・`DBModel.Query` に `[]byte` で渡した値（`[]any` の中の `[]byte` も）を、`BYTEA` の列にそのまま保存し、`=` と `= ANY` の条件でも同じバイト列の行に当たる。これまでは文字として送っていたので、逆斜線（`0x5c`）を含む値が別のバイト列で保存される場合があり、`0x00` や UTF-8 でないバイトを含む値は失敗した。`string` で渡した値と、`BYTEA` でない列に `[]byte` で渡した値の動きは変わらない。

### Performance

- TypeScript（MySQL）: 整数と `BIT` の列の値を、値ごとの `typeCast` でなく、列の型ごとにまとめて変換する。
- TypeScript（再生成後）: 書き込みで返る鍵の列を、呼ぶたびでなく、読み込みの時に 1 回だけ決める。SQLite の行は、途中の一覧を行ごとに作らずにモデルにする。
- TypeScript: 1 文ごとの Promise の生成を減らした。範囲・middleware・トランザクションの状態を、1 つの `AsyncLocalStorage` で持つ。
- TypeScript: 生成したコードの PostgreSQL の文も、2 回目から準備した文を使い回す。
- TypeScript の SQLite: 接続ごとに、用意した文を 128 個まで使い回す。
- 5 言語（再生成後）: 1 行だけを読む時（`findOne` と、1 つの主キーの `findById`）の関連は、行とキーを一覧に入れずに組み立てる。返る値と SQL は替わらない。
- Rust: 関連の読み取りで、行を複製せずに結び付ける。
- Go・Rust・PHP: PostgreSQL・MySQL の形に書き替えた SQL を覚え、同じ文で繰り返さない（1,024 件まで）。
- Go: 同じリクエストの中の文で、`ExecutionContext` を作り直さない。
- Rust: PostgreSQL・MySQL の行の列の名前と型を、結果ごとに 1 回だけ調べる。
- Go: `OpenMysql` と `SetConfig` で開いた MySQL は、接続ごとに、準備した文を 512 件まで使い回す。
- Go: `OpenSqlite` と `SetConfig` で開いた SQLite は、接続ごとに、準備した文を 512 件まで使い回す。自分で開いた `*sql.DB` を渡した時は、1 つのリクエストの中の 2 回目から使い回す。
- Go: SQLite の driver（modernc.org/sqlite）を 1.50.0 に上げ、同じ接続で準備した文を、準備し直さずに実行するようにした。
- Python: 行ごとに辞書を作らない。DB の値は、ドライバーが読む時に決まった型の値になり、読んだ後に 1 つずつ直さない。

### 直っていない物

- MySQL の `DBModel` で、宣言の型が分からない列（JOIN した表・別名など）を含む 2 組以上の組の一覧に、時差の付いた日時の文字を渡す形（2.3.17 と同じ）。避け方: `((a = ? AND b = ?) OR (a = ? AND b = ?))` のように列ごとの条件に分ける。`NOT IN` は、その全体を `NOT ( … )` で囲む。
- TypeScript（PostgreSQL）: `BYTEA` の列に文字を渡した `create` と条件（`=`・`IN`）は、文字を PostgreSQL の書き方（`\x` の 16 進と、逆斜線の記法）として読む（2.3.17 と同じ）。文字のとおりに渡すには `Buffer.from(text)` を使う。文字とバイト列を一緒に渡した `createMany`・`updateMany`・`findById` は、文字を UTF-8 のバイト列にする。
- MySQL の生成したコード: 文字の列（`VARCHAR` など）を `decimal()` と宣言し、引数で値を渡す `BETWEEN`・`NOT BETWEEN`（この版から書ける形）の、2 つの値の一方だけを文字で渡した時（`[1, '7']` など）は、エラーにならずに、数の範囲と違う行に当たる。`update`・`delete` でも同じで、範囲の外の行（`'10'` など）も書き替え・削除し、範囲の中の行（`'07'` など）が抜ける事も在る。避け方: 2 つとも数で渡す（`[1, 7]`）。2 つとも文字で渡すか、列を `text()` と宣言すると、数の大小でなく文字の順で比べる。TypeScript と PHP で確かめた。Go・Python・Rust は確かめていない。
- TypeScript（MySQL の `DBModel`。どれも、宣言と DB の型が違う列）:
  - `float()` と宣言した `DECIMAL`（`NUMERIC`）の列は、読むと失敗する（PostgreSQL の `NUMERIC` も同じ）。`decimal()` と宣言する。
  - `text()` と宣言した `INT` の列に、数でない文字を渡した一覧と、小数や数でない文字を渡した組の一覧の `update`・`delete` は失敗する（2.3.17 も同じ）。
  - 関連の鍵の一方が文字の列、もう一方が `DECIMAL` の列で、両方を `decimal()` と宣言した時は、書き方の違う同じ数（`1.5` と `1.50`）の子が抜ける場合がある（2.3.17 も同じ）。2 つの列を同じ型（`DECIMAL`）にそろえる。
  - `text()` と宣言した `DECIMAL` の列に、小数の在る数とほかの値を混ぜた一覧（`IN`・`findById`）は、近い値の行にも当たる（`delete` でも同じ）。2.3.17 より当たる行が多い場合がある。`decimal()` と宣言する。

### 公開版（2.3.17）より大きく遅くなる所

次の書き方は、2.3.17 より遅くなる。避け方が在る物は、書き添える。

- TypeScript（MySQL の `DBModel`）
  - 件数の多い小数の一覧の条件（`IN` など）。名指した値の行だけを返すため。避け方は無い。
  - 小数か、16 桁以上の数を文字で書いた値が入った、組（2 列以上）の一覧の条件。避け方は無い。
  - 数の形の文字とほかの文字が混ざる、件数の多い組（2 列以上）の一覧の読み。避け方は無い。
  - `returning` を指定した `updateMany` で、行が多く、鍵が `DECIMAL` の列か、値を文字で渡す `BIGINT` の列の時。避け方: 返す行が要らなければ、`returning` を指定しない。
  - `where` を指定した、文字の鍵の `belongsTo` の先読み（文が 1 本増える）。避け方: 鍵を数の列にする。
- TypeScript（SQLite の `DBModel`）
  - 列の多い `createMany`。避け方は無い。
  - 文字の列に数を渡す `createMany`。避け方: 文字の列には文字（`String(n)`）を渡す。
- Go（MySQL）
  - `sql.Open` で開いた `*sql.DB` を渡している時の、トランザクションの外の読み。避け方: `OpenMysql` か `DBModel` の `SetConfig` で開く。
- 生成したコード（MySQL。5 言語）
  - 文字の列の一覧だけの条件の読み。避け方は無い。
  - 件数の多い、主キーの一覧の読み。避け方は無い。
  - 小数の列の一覧の条件の読み。避け方は無い。

### 1 系から移る人の手順

上の「更新の前に確認する変更」に加えて、1 系（1.2.x）のコードでは次を直す。

- `Middleware.run` で囲まずに SQL を実行するスクリプト・バッチ・キューの処理・試験は、`await Middleware.run(async () => …)` で囲み、処理を Promise で返す（Node の HTTP サーバのリクエストは、それ自体が範囲）。
- 型を書かない `@column()` はモデルの宣言でエラー。型を書く: `@column.text()`・`.bigint()`・`.float()`・`.decimal()`・`.boolean()`・`.datetime()`・`.date()`・`.uuid()`・`.json<T>()`・各配列・`.passthrough()`。`@column.number()` は `bigint()`・`float()`・`decimal()` に書き替える。
- `@column.custom(cast, serialize)` は、列を `@column.text()` などで読み、変換は getter か使う所で書く。
- `@column.datetime()` の値は、DB の文字の形の `string`（時差を持つ列は時差付き）。`.datetimeArray()` の要素も、同じ文字の `string`。`Date` が要る所で `new Date(value)` にする。書く値には `Date` も渡せる。
- `execute()`・`query()` の行、`returning` の `PkeyResult.values`、`.text()`・`.passthrough()` の整数の列は、整数が `bigint`（SQLite の `.passthrough()` は `number`、2^53 を超える値は文字列）。比較は `1n` で行い、`JSON.stringify` の前に変換する（`count()` は `number` のまま）。
- PostgreSQL・MySQL の日付・時刻は、`execute()`・`query()` の行でも DB の文字の形の `string`。
- 同じプロセスで `pg` を直接使うコードは、litedbmodel の PostgreSQL の driver を読み込んだ後、`pg` の型の変換が替わる（整数は `bigint`、日付・時刻は文字列）。
- `update`・`updateMany` の `undefined` の列は書かない（`SKIP` と同じ）。NULL を書く所は `null` を渡す。
- `transaction()` の中で失敗した文の例外を捕まえてそのまま戻ると、DB がトランザクションを取り消していた時は `TransactionRolledBackError` になる。失敗を外へ出すか、savepoint の中で実行する。
- `litedbmodel/drivers` の `FindByPkeysOptions`・`SelectPkeysOptions` の型は無くなる。
- 公開しなくなった名前は次の替わりを使う。

| 1 系の名前 | 替わり |
|---|---|
| `DBConditions`・`DBOrConditions`・`and`・`_legacyOr`・`normalizeConditions`・`ConditionValue` | `[Column, value]` の tuple、`Model.or()`、`Conditions` |
| `dbTupleIn`・`DBTupleIn` | 複数の列の tuple の条件 |
| `getTransactionContext`・`getTransactionClient` | `DBModel.inTransaction()`・`DBModel.getCurrentConnection()` |
| `getDBConfig` | `DBModel.getDBConfig()` |
| `createHandlerWithConnection`・`createHandlerWithClient` | 無し |
| `preloadRelations`・`createRelationContext`・`LazyRelationContext`・`RelationConfig` | 無し（関連はプロパティを読むとまとめて読み込む） |
| `LazyLoadingDBModel` | `DBModel` |
| `castTo*`・`getTypeCast`・`setTypeCastImpl`・`resetTypeCastImpl`・`TypeCastFunctions` | 列の型の decorator（変換の差し替えは無い） |
| `getColumnMeta`・`getRelationMeta`・`getModelPropertyNames`・`createColumn`・`isOrderColumn`・`isOrCond`・`isSql*`・`columnsToNames`・`orderToString`・`pairsToRecord`・`condsToRecord` | 無し |
| 型の名前 `CV`・`ColumnMeta`・`ColumnOf`・`CondElement`・`CondOf`・`ModelOfColumn`・`OrCond`・`OrderColumnOf`・`RelationMeta`・`RelationType`・`SubqueryCondition`・`DBToken` | 無し |

## [2.3.17] - 2026-12-30

**上げる前に、次の 8 つを確かめる。**

1. **PHP・Go の生成コードで PostgreSQL の `BYTEA` にバイト列を書いている場合は、値の渡し方を替える。この版でも、データが失われる場合がある**（下の「書き込みで、渡した値と違う値が」の節）。
2. **MySQL の一括の書き込みを使う生成コードは、上げた後に生成し直す。**
3. **MySQL の `DECIMAL` の列を `@column.decimal()` でない型で、`BIGINT` の列を `@column.bigint()` でない型で宣言している場合は、宣言を替える。** 替えないと、近い値の行を読み・書き替え・削除する場合が残る（下の「`DECIMAL` の列は」の節）。
4. **バイト列（`Buffer`・`Uint8Array`）を書いていた表は、前の版で書いた行を直す**（下の「前の版で書いたバイト列の行」）。
5. **MySQL の生成コードの一覧の条件に、小数が 31 桁以上の値（文字か、`1e-31` のような小さい数）を渡している場合は、1 件ずつの `=` の条件に替える。この版でも、名指していない、値が 0 の行に当たる**（削除なら、その行が消える。下の「MySQL の生成コードの一覧の条件」の節）。
6. **MySQL の文字の列（`VARCHAR`・`CHAR`・`TEXT`）を数か真偽値と宣言している場合は、宣言を `@column.text()` に替える。`VARBINARY` の列では、値を 1 件ずつの `=` で渡す。この版でも、生成コードの一覧の条件が、名指していない行に当たる**（同じ節）。
7. **TypeScript の `DBModel` で、2^53（9007199254740992）以上になり得る整数の鍵を `@column.number()` と宣言している場合は、`@column.bigint()` に替える。どのデータベースでも当たる。この版でも、読んだ行の鍵で、別の行を更新・削除する**（下の「大きい整数の鍵」の節）。
8. **TypeScript の `DBModel` で、MySQL の日時の列に、時差の付いた日時の文字（`2026-01-02T09:00:00+09:00` など）を条件で渡している場合は、列を `@column.datetime()` と宣言し、値を左に置く `? IN (列1, 列2)`・`? NOT IN (列1, 列2)` と、文字で書いた 2 組以上の組の一覧は、列ごとの条件に分ける。この版でも、名指していない行に当たる**（削除なら、その行が消える。下の「時差の付いた日時の文字」の節）。

### 大きい整数の鍵は `@column.bigint()` と宣言する（TypeScript の DBModel、全部の DB。この版では直っていない。2.3.16 も同じ）

`@column.number()` と宣言した列は、JavaScript の数で読むので、2^53 より大きい整数が、近い値に丸まる場合がある。読んだ行の鍵で `update()`・`delete()` をするか、関連を読むと、エラーにならずに、丸めた値の行に当たる。64 ビットの ID を生成する表が、これに当たる。

例: 主キーが 9007199254740992 と 9007199254740993 の 2 行が在る時、後の行を読んで、その鍵で `delete()` すると、前の行が消える。

直し方: 鍵の列を `@column.bigint()` と宣言する。値は `bigint` になる（`JSON.stringify()` は、そのままでは `bigint` を文字にできない）。前の版が別の行を書き替えていないか、隣り合う値の鍵の行を確かめる。

### MySQL の生成コードの一覧の条件（この版では直っていない。2.3.16 も同じ）

- **値が 0 の行に当たる。** 一覧の値に、小数が 31 桁以上の値（文字か、`1e-31` のような小さい数）が在ると、名指していない、値が 0 の行も読み・書き替え・削除する。30 桁に丸めて比べるので、丸めた値の行にも当たる。避け方: その値は、1 件ずつの `=` の条件で渡す。
- **文字の列を数と宣言すると、別の行に当たる。** `VARCHAR`・`CHAR`・`TEXT`・`VARBINARY` の列を `decimal()`・`bigint()`・`number()`・`boolean()` と宣言し（Go・Rust は `decimal()`）、文字の値を渡すと、`'001'` の条件が `'1'` や `'1.0'` の行も読み・書き替え・削除する。避け方: 文字の列は `text()` と宣言するか、値を 1 件ずつの `=` で渡す。`VARBINARY` の列は、`text()` と宣言すると `DBModel` の読みが失敗するので、1 件ずつの `=` で渡す。
- **名指した行に当たらない。** `DECIMAL` の列の整数部が 36 桁以上の値の行と、`DOUBLE` の列の 1e35 以上・1e-30 未満の値の行は、検索・削除・関連から落ちる。整数部が 36 桁以上の値か 1e35 以上の値を含む一覧の `NOT IN` は、1 行も返さない。1e-30 未満の値を含む `NOT IN` は、その値の行を除かずに、値が 0 の行を除く場合がある。避け方: 値を 1 件ずつの `=`・`<>` で渡す。

### `DECIMAL` の列は `@column.decimal()`、`BIGINT` の列は `@column.bigint()` と宣言する（MySQL、DBModel）

次の時に、指定していない近い値の行も、読み・書き替え・削除する場合がある。

- `DECIMAL` の列を `decimal()` でない型で、`BIGINT` の列を `bigint()` でない型で宣言し、有効 16 桁以上の値を、文字の一覧で条件にした時（`number()` では、型の検査を外して文字を渡した時）。
- `DECIMAL`・`BIGINT` の列を `text()` か `number()` と宣言し、列に索引が無く、2^53 を超える鍵で `updateMany()` か、主キーが 2 列の `findById()` を呼んだ時。

例: `DECIMAL(20,6)` の `amount` を `@column.text() amount?: string` と宣言すると、`[[Order.amount, ['12345678901.234561', '1.5']]]` は `12345678901.234562` の行にも当たる。

探し方: `DECIMAL` と `BIGINT` の列を次の SQL で出し、モデルの宣言と見比べる: `SELECT table_name, column_name, column_type FROM information_schema.columns WHERE table_schema = DATABASE() AND data_type IN ('decimal', 'bigint') ORDER BY table_name, ordinal_position`

直し方: この版に上げて、宣言を `@column.decimal()`・`@column.bigint()` に替える。`decimal()` の値は、読む値も書く値も文字のままで、ほかのコードは変わらない。

### MySQL の時差の付いた日時の文字（TypeScript の `DBModel`。次の 3 つは、この版では直っていない。2.3.16 も同じ）

次の条件に、時差の付いた日時の文字（`2026-01-02T09:00:00+09:00` など）を渡すと、名指していない行に当たる場合がある（書き替えと削除でも同じ）。`@column.datetime()` と宣言した列に、一覧で渡す形は、正しい行に当たる。

- **値を左に置く `? IN (列1, 列2)` と `? NOT IN (列1, 列2)`。** 避け方: 列ごとの条件に分ける。`IN` は、列ごとの `=` を `or()` でつなぐ。`NOT IN` は、列ごとの `<>` を、1 つずつの条件で並べる（全部を満たす行になる）。
- **`@column.datetime()` でない型で宣言した日時の列（`@column.text()`・`@column.date()`・`@column.passthrough()` など）に、2 つ以上の値を一覧で渡す形。** 避け方: 列を `@column.datetime()` と宣言する。
- **文字で書いた、2 組以上の組の一覧（`(at, id) IN ((?, ?), (?, ?))` と `NOT IN`）。** 避け方: `((at = ? AND id = ?) OR (at = ? AND id = ?))` と書く。`NOT IN` は、その全体を `NOT ( … )` で囲む。列で書く形（`[[Order.at, Order.id], 一覧]`）は、正しい行に当たる。

1 つ目の形は、`Date` で渡しても避けられる。ただし、`Date` はプロセスの時間帯の時刻として比べるので、プロセスの時間帯が、データベースの接続の時間帯と同じ時に限る。違う時は、値 1 つの `=` に `Date` を渡した時と同じ行に当たる。

### Fixed: MySQL の `DECIMAL`・`BIGINT` の列の条件が、指定していない近い値の行に当たる

**TypeScript の DBModel**

- 2 つ以上の値の一覧の条件（`find`・`count`・`update`・`delete` の `[列, 一覧]`・`in()`・`notIn()`・`IN (?)`・`dbIn()`・`dbCastIn()`・1 列の `dbTupleIn()`・`or()`・副問い合わせ・JOIN した表の列・別名を付けた列。`?` が 2 つ以上在る条件の中の `IN (?)` も）、`BETWEEN`、関連の読み込み、`updateMany()` の鍵で、条件に無い行を読み・書き替え・削除する場合があった。一覧は、渡した値のとおりに比べたうえで、数の列では数としても比べる。
- 組が 1 つだけの一覧の条件（`[[Order.a, Order.b], [['1234567890123456789', '1']]]` と `(a, b) IN ((?, ?))`・`NOT IN`）に、有効 16 桁以上の数を文字で渡すと、`BIGINT` の列の近い値の別の行に当たっていた。列ごとの `=` と同じ行に当たる。
- `update()`・`createMany()`・upsert・`updateMany()` の `returning` が、`DECIMAL` の鍵の近い値の行まで読み直して、失敗するか、書いていない行の鍵を返す場合があった。`VALUES` に複数の行を書いた SQL も同じ。書いた行の鍵だけを返す。
- 指数の形の値（`'1e-31'` など）と、列が持てない桁数の値が、丸めた値の行に当たる場合があった。どの行にも当たらない（値 1 つの `=` と同じ）。2 列の鍵の条件・`findById()`・`updateMany()` の鍵で、列が持てない桁の値が別の鍵に丸まるのも直した。
- 空の一覧を `? IN (列, …)` に渡すと、条件が消えていた（`delete` では、ほかの条件に合う行が全部消える）。
- `update()`・`delete()` の `returning` は、条件の値の数の 2 乗の時間がかかっていた（1,000 件で約 39 ms が 7 ms になる）。

**Python・PHP・Go・Rust の実行部**

- `createMany`・upsert・`updateMany` の `returning`（`VALUES` に複数の行を書いた SQL を含む）が、`DECIMAL`・`BIGINT` の鍵の近い値の行まで読み直していた。直っていないのは、鍵を指数の形の文字（`1.2345E-7` など）か前後に空白の在る数の文字で渡した時、鍵に PHP の `float` を含む時、鍵に Rust の `Float` の絶対値が `1e-4` 未満の値を含む時。指数の形は、小数の形で渡す。
- Go: MySQL で、`DELETE … RETURNING` が 200 行以上の時に壊れた値の行を返し、`UPDATE … RETURNING` が失敗していた。

**替わる動き**

- middleware が受け取る文では、一覧の値の `?` に `/*n*/` の印が付く（引数の値と型は変わらない）。`DECIMAL`・`BIGINT` と宣言した列に数の文字の鍵を渡した `updateMany()` と 2 列の `findById()` では、`/*l*/` の印も付き、鍵の値を 2 回か 3 回渡すため、引数の数が替わる。`?` が 2 つ以上在る条件に一覧を渡すと、`DECIMAL`・`BIGINT` の列では、一覧が `?, ?, …` に展開された文になる。
- `DECIMAL`・`BIGINT` と宣言した列の一覧で、数の文字を含む物は、データベースに届く文が `列 IN (…) AND (COERCIBILITY(列) < 5 OR COERCIBILITY(IFNULL(列, 列)) < 5 OR 列 IN (…))` の形になり、値を 2 回渡す。列が、DB では文字・日付・時刻の列の時は、2.3.16 と同じ行に当たる。
- 宣言の型が分からない列（文字で書いた条件の、JOIN した表・別名・副問い合わせの列と、`?` のほかの条件も在る文字の中の列）の一覧に、小数の在る数か有効 16 桁以上の数の文字、時差の付いた日時の文字が在る時も、`/*n*/` の印が付き、データベースに届く文は値を 2 回渡す。列が文字・日付・時刻・`YEAR` の時は、2.3.16 と同じ行に当たる（時差の付いた日時は、日時の列で正しい行に当たる）。索引は使い続ける。一覧 1,000 件の `find()`（表 20,000 行、索引在り）は、1.7〜4.9 ms が 2.3〜5.7 ms になる。10,000 件では、`DECIMAL` と 19 桁の `BIGINT` が約 1.5〜1.6 倍（13 ms が 20〜21 ms）、時差の付いた日時が約 4 倍（15 ms が 60 ms）になる。一覧でない条件（`price > ?` など）でも、値に小数の在る数か 16 桁以上の数の文字が在ると印だけが付く。データベースに届く文は変わらない。
- 組が 1 つだけの一覧の条件に、16 文字以上の数の文字を渡すと、文が `(a, b) = (?, ?)`（`NOT IN` は `<>`）になる。引数は変わらない。
- `DECIMAL` と宣言した `YEAR` の列の一覧は、2 桁の年の文字を、2.3.16 と同じ年の行に当てる。1〜2 桁の数か、数でない文字を含む一覧（`2024.00000000000001` のような、年に丸まる有効 16 桁以上の数を含む物を除く）には、年の整数の行を、渡した値のとおりに比べる条件が付く。
- **`DECIMAL` の列の一覧は、正しく比べる分だけ遅くなる**（MySQL 8.0、`DBModel`）。

| 操作 | 2.3.16 | 2.3.17 |
|---|---|---|
| `find()`、一覧 10,000 件（表 10,000 行） | 11.8 ms | 22.5 ms |
| `find()`、一覧 1,000 件（表 10,000 行） | 1.7 ms | 2.8 ms |
| `find()`、一覧 100 件（表 100,000 行） | 0.50 ms | 0.89 ms |
| `update()`、一覧 1,000 件 | 3.1 ms | 4.3 ms |
| `updateMany()`、1,000 行 | 4.6 ms | 5.0 ms |
| `createMany()` の `returning`、1,000 行 | 6.5 ms | 8.7 ms |

  数か `bigint` で渡した一覧と、`BIGINT` と宣言した列の、2^53 未満の整数の文字だけの一覧は、文も速さも、ほぼ変わらない。

**直っていない物**（2.3.16 と同じ比べ方）

- 列の前に計算が在る条件（`price + tax IN (?)` など）と、`NOT 列 IN (…)` の形。
- 組が 1 つだけの一覧の条件で、組の中に関数や副問い合わせを書いた形（`(a, b) IN ((?, ABS(?)))` など）。`(a = ? AND b = ABS(?))` と書く。`NOT IN` は `NOT (a = ? AND b = ABS(?))` と書く。
- 条件の文字の中に書いた、副問い合わせの `WHERE`・`ON` の直後と、`CASE` の `WHEN` の直後に在る、組が 1 つだけの一覧。上と同じに書く。
- 宣言の型が分からない `DECIMAL` の列（文字で書いた条件の、JOIN した表・別名の列など）の、15 桁以下の整数の文字を含む一覧（`x.price IN (?, ?)` に `'7'`・`'8'`。数や `null` が混ざる時も。小数の在る数か 16 桁以上の数の文字も在れば、当たらない）は、`7.00000000000000001` の行にも当たる。`(x.price = ? OR x.price = ?)`、`NOT IN` は `NOT (x.price = ? OR x.price = ?)` と書く。
- 1 つの条件の文字に、時差の付いた日時の値と、`DECIMAL` の列の一覧か、`BIGINT` の列の、文字に数か `null` が混ざる一覧が一緒に在る形（`price IN (?, ?) AND at >= ?` など）。条件を 2 つに分ける（`['price IN (?, ?)', [...]]` と `['at >= ?', ...]`）。
- 値を左に置く `? IN (x.a, x.b)` で、列の型が分からない時（JOIN した表・別名の列）に、小数の在る数か 16 桁以上の数の文字を渡す形。`(x.a = ? OR x.b = ?)`、`NOT IN` は `NOT (x.a = ? OR x.b = ?)` と書く。
- `DECIMAL` の列を `bigint()` と宣言し、2^53 未満の整数の文字の一覧を渡した時。
- Python・PHP・Go・Rust の `returning` の読み直しは、小数の在る `DECIMAL` の鍵で、約 1.4×10^14 を超える整数の値と、その 0.01 違いの行を区別しない。
- 条件を文字で書き、列の名前を、宣言と違う大文字・小文字で書いた一覧。宣言のとおりに書くか、モデルの列で渡す。
- MySQL の生成したコードで、関連の `where` に `DECIMAL` の列の一覧を渡す形。`IN` は値ごとの `=` を `or()` に並べ、`NOT IN` は値ごとの `<>` を並べる。

**2.3.16 と替わるので、気を付ける物**: `DECIMAL`・`BIGINT` と宣言した列が、DB では文字の列の時、小数が 31 桁以上か 66 桁以上の数の文字を、`updateMany()` か 2 列の組の鍵にすると、その行は更新されない（2.3.16 では更新された）。

次の 3 つも、2.3.16 と替わる（MySQL）。

- `TIME` の列を数と宣言し、時刻でない数（`20240102` など）と文字を混ぜた一覧の `update()`・`delete()` は、失敗になる（どの行も書き替えない）。
- 索引の在る `YEAR` の列を数と宣言し、日付・時刻の文字と数の文字を混ぜた `NOT IN` の `update()`・`delete()` は、失敗になる（どの行も書き替えない）。
- 生成コードで、日付の列を `bigint()` と宣言した時の、2 列の鍵の upsert の `returning` は、型の違いの失敗でなく、0 件を返す（この宣言は、2.3.16 でも使えない）。

### Fixed: 書き込みで、渡した値と違う値が、エラーにならずに保存される

小数や大きい整数を MySQL に書いている場合、バイト列（`Buffer`・`Uint8Array`）を書いている場合と、**PHP の生成コードで小数を書いている場合（どの DB でも）**は、2.3.17 に上げる。

- **PHP・Go の生成コードで PostgreSQL の `BYTEA` にバイト列を書いている場合は、値の渡し方を替える。この版でも、データが失われる。** PHP は、最初の `0x00` から後ろが無くなる。PHP と Go は、逆斜線（`0x5c`）を含むバイト列が、別のバイト列になる場合がある。条件（`=` など）に渡すと、別の行に当たる場合がある。16 進の文字で渡す（PHP は `'\\x' . bin2hex($bytes)`、Go は `\x` に `hex.EncodeToString(b)` をつなぐ）。書き込み・一括の書き込み・条件とも同じ。前の版で失われた分は、元に戻せない。
- **MySQL の一括の書き込みを使う生成コードは、生成し直す。**
- **バイト列を書いていた表は、前の版で書いた行を直す。** 版を上げても、前の版が JSON の文字で書いた行は、そのまま残る。その行は、バイト列の条件（`=` など）と、バイト列を鍵にした関連で、新しく書いた行と合わない。直し方は、下の「前の版で書いたバイト列の行」に書く。

**MySQL の小数と大きい整数（TypeScript の `create()`・`createMany()`・upsert と、5 言語の生成コードの一括の書き込み。2.2.0 から 2.3.16）**

- 小数が、末尾の桁の違う値で保存される場合があった（`0.09016994374947451` が `0.09016994374947453` など。0〜1 の乱数で約 1 割）。MySQL が、JSON の中の小数を約 16 桁までしか正しく読まないため。
- 64 ビットに入らない整数と、`DECIMAL(65,30)` に入らない数（`2n ** 64n`、`1e35`、`1e-31` など）は、NULL か別の数になる場合があった。`NaN`・`Infinity` は NULL になっていた。
- `updateMany()` は、2^53 を超える整数と、指数で書く数（`1e-7`、`1e300` など）を同じ列に書くと、整数の桁が落ちていた。これは 1 系の版にも在る。

次の 3 つは SQL が生成コードの中に在るので、生成し直すと直る。ほかは、生成し直さなくても直る。

- 一括の更新で、`@column.decimal()` の列の、整数部が 36 桁以上の値が NULL になっていた。
- 一括の更新で、`@column.number()` の列の、約 1e35 以上の数が NULL に、2^63 以上の整数の値が別の数になり、約 1e-14 より小さい数の末尾の桁が落ちていた。
- 一括の追加で、`@column.bigint()`・`@column.boolean()` の `BIT` の列に、数でなく文字の番号を書いていた（`5` が `53`）。

渡した値のまま保存するか、列に入らない値なら、エラーになる。

- **替わる動き**: MySQL の `create()`・`createMany()`・upsert（`DBModel`）と、生成した TypeScript の `createMany`・`updateMany`・upsert に `NaN`・`Infinity`・`-Infinity` を渡すと、NULL を保存せず、エラーになる。1.2 系では、前からエラーになる。列に入らない数も、NULL でなくエラーになる。
- **替わる動き**: MySQL の文字の列に、`create()` で小数を書くと、`'1.500000000000000000000000000000'` でなく `'1.5'` になる。小数の在る `createMany()` は、これまでどおり小数が 30 桁の形になる。生成コードでは、`1e-7` のような小さい数が、`'0.0000001'` でなく指数の形（`'1e-7'`・`'1.00000000e-7'`）になる。指数の書き方は言語ごとに違う（Python は `1e-07`、PHP は `1.0e-7` など）。文字の列には文字を書く。
- **替わる動き**（MySQL。生成し直さなくても替わる）: 自分で書いた SQL の `?` に小数の一覧を渡すと、要素が JSON の数でなく文字になる。`JSON_CONTAINS()` と `MEMBER OF()` のように JSON の型まで比べる式は、当たらなくなる。`JSON_TABLE()` で型を書いて読む。整数と文字の一覧は変わらない。
- **替わる動き**（生成し直した一括の更新。`@column.number()` で宣言した列）: `BIT` の列に書くと、エラー（`Data too long`）になる。`@column.number()` のままだと、一括の追加は、これまでと同じく文字の番号を書く。MySQL の `BIT` の列は、`TINYINT`・`BIGINT` などの整数の列に替える（`@column.bigint()`・`@column.boolean()` で宣言すると、書けるが、読みがエラーになる）。`JSON` の列に数を書くと、エラーにならず、その数を保存する。`BIGINT UNSIGNED` など符号なしの整数の列に -0.5 より大きい負の小数（`-0.1` など）を書くと、エラーにならず、一括の追加と同じく 0 を保存する。
- 64 ビットに入る整数だけの列と、文字だけの列は、`create()`・`createMany()` の SQL が変わらない。MySQL の `update()` で書いた値は、これまでも正しい。

**バイト列（TypeScript の DBModel）**

- `Buffer`・`Uint8Array` が、中身でなく JSON の文字（`{"type":"Buffer","data":[…]}`、`{"0":1,…}`）として保存される場合があった。MySQL の `create()`・`createMany()`・upsert と、PostgreSQL の `create()` と 1 行の upsert は、2.2.0 から。SQLite は、`update()`・`updateMany()` を含む全部の書き込みで、1 系の版にも在る。
- PostgreSQL の `createMany()`・`updateMany()` は、型の宣言の無い列（`@column.passthrough()`）のバイト列でエラーになっていた。`bytea` として書く。

- バイト列の列を関連（`hasMany` など）の鍵にすると、MySQL と SQLite は、SQL で直に入れた行を空で返し、PostgreSQL はエラー（`operator does not exist: bytea = jsonb`）になっていた。その鍵の行を返す。UTF-8 の文字にならない別々の鍵を、同じ鍵と見る誤りも直した。バイト列でない鍵の SQL は変わらない。

**PHP の生成コードの小数と `false`（MySQL・PostgreSQL・SQLite。2.0 系から）**

- 小数が、14 桁に丸められて保存されていた（`0.1 + 0.2` の `0.30000000000000004` が `0.3` になる。0〜1 の乱数では、ほぼ全部が替わる）。`php.ini` の `precision` が既定の 14 の時に当たる。1 件ずつの書き込みは 3 つの DB、一括の書き込みは PostgreSQL。条件の値も同じに丸めていた。元の値に戻る最短の桁で渡す。`precision` の設定に依らない。生成し直しは要らない。
- **丸めて保存された値は、元に戻せない。** 元の値が別に在る時は、書き直す。
- **替わる動き**: 前の版が丸めて保存した行は、同じ小数を `=` の条件に渡しても当たらなくなる。小数は、幅を持たせた条件で引く。
- `false` は、空の文字で渡していた。MySQL と PostgreSQL ではエラーになり、SQLite では空の文字 `''` が保存されていた。`0` を渡す。SQLite の `''` の行は、`UPDATE users SET active = 0 WHERE active = ''` で直す。

**Rust の生成コードの SQLite の一括の書き込みと、一覧の条件**: 2^63 以上の整数の値の小数（`1e19`、`1e300` など）が、2^63 になっていた。

**直っていない物**: TypeScript の生成コードの、SQLite の一括の書き込みと一覧の条件は、1e118 以上と 1e-83 より小さい小数で、末尾の桁が替わる場合がある。better-sqlite3 11.5.0〜12.8.0 の中の SQLite が、JSON の中の数をそう読むため。DBModel の書き込みは当たらない。

- PHP・Go の生成コード × PostgreSQL の `BYTEA`: 上のとおり。UTF-8 の文字にならないバイト列は、一部がエラーになる。Rust は、`BYTEA` の列への書き込みがエラーになる。TypeScript（`Uint8Array`）と Python（`bytes`）は正しい。
- PHP の生成コード × MySQL の `BIT`: 1 件ずつの書き込みで、整数を渡すと文字の番号が保存される（`5` が `53`）。バイトの文字列で渡す（`BIT(8)` は `chr(5)`、`BIT(16)` は `pack('n', 5)`）。
- `@column.number()` で宣言した MySQL の `BIT` の列: 生成コードの一括の追加で、文字の番号が保存される（5 言語）。整数の列に替えるか、`view` の中で `CAST(列 + 0 AS SIGNED)` として読み、`@column.bigint()` と宣言する（`BIT(64)` で一番上のビットが 1 の値は、負の数になる）。`DBModel` は `@column.custom()` で宣言する（README に例）。
- PHP の生成コードの関連: 小数の列を鍵にすると、14 桁目より後だけが違う 2 つの鍵を、同じ鍵と見る。鍵には整数か文字の列を使う。
- 4 バイトの小数の列（PostgreSQL の `REAL`、MySQL の `FLOAT`）を鍵にした関連: `0.1` のように 4 バイトでちょうど表せない値の鍵で、エラーにならずに子が空になる（`DBModel` で確認。前の版と同じ）。`DOUBLE PRECISION`・`DOUBLE` か、整数・文字の鍵にする。
- 生成コードの読みがエラーになる宣言（前の版と同じ）: 小数の列の `@column.number()`、MySQL・SQLite の `BOOLEAN` の `@column.boolean()`、`BIT` の列、Python の MySQL・PostgreSQL と Rust の PostgreSQL の `@column.decimal()`。避け方は README に在る。
- 生成コードの `@column.decimal()` の一括の書き込み（`createMany`・`updateMany`・upsert）は、PostgreSQL の `NUMERIC` の列で失敗する（前の版と同じ）。`create`・`update` で 1 件ずつ書く。Rust は、`decimal()` の一覧の条件も失敗する。
- SQLite × 生成した TypeScript の一括の書き込み（`createMany`・`updateMany`・upsert）: `Infinity`・`-Infinity` は NULL で保存される（前の版と同じ）。`DBModel` は値のまま保存する。
- SQLite × Go・Rust・PHP（生成コードと、直に書く SQL。前の版と同じ）: バイト列は `TEXT` の型で保存される。同じ書き方で書いた行は `=` の条件で見つかるが、別の道具や言語が `BLOB` の型で書いた行には当たらない（エラーなしで 0 行）。書く側と探す側を、同じ言語の同じ書き方にそろえる。
- MySQL × 生成コードの `updateMany`（TypeScript・Python・PHP で確認。前の版と同じ）: `VARCHAR`・`CHAR`・`TEXT` の列を `@column.bigint()`・`@column.boolean()` と宣言すると、`5` が `5.000000000000000000000000000000`、`true` が `1.000000000000000000000000000000` で保存される。`@column.text()` と宣言し、文字を渡す。`DBModel` と、`create`・`update`・`createMany`・upsert は正しい。

**前の版で書いたバイト列の行**: 中身を元に戻せる。直す前に、表の写しを取る。戻す処理は、版を上げた後に 1 回だけ流す。

1. 直す行を探す。列に JSON の文字を正しい中身として入れている場合は、その行も見つかるので、除く。
   - SQLite: `SELECT id FROM files WHERE typeof(content) = 'text'`
   - MySQL: `SELECT id FROM files WHERE content LIKE '{"data": [%"type": "Buffer"}' OR content LIKE '{"0": %}' OR content = '{}'`
   - PostgreSQL: `SELECT id FROM files WHERE substring(content FROM 1 FOR 5) = convert_to('{"0":', 'UTF8') OR content = convert_to('{}', 'UTF8')`

2. 見つけた行を読み、[2.3.17 の変更履歴](https://github.com/foo-ogawa/litedbmodel/blob/v2.3.17/CHANGELOG.md)の同じ節に在る関数 `restore()` で戻した値を `update()` で書く。

前の版が書いた形でない値は、エラーになる。`{}` だけは、空の `Uint8Array` を書いた行と見分けられない。

小数と、NULL になった数は、保存した値からは戻せない。

**2.3.16 のままで避ける書き方（DBModel）**: MySQL の小数と大きい整数は、`String(v)` の文字で渡す。バイト列は、MySQL は `dbDynamic('UNHEX(?)', [buf.toString('hex')])`、PostgreSQL は `decode(?, 'hex')`、SQLite は `unhex(?)` で渡す。

### Fixed: `findById()` が、`select` と `order` 以外の指定を、エラーにならずに落とす（TypeScript、全部の DB）

`findById()` の 2 番目の引数の `forUpdate`・`forShare`・`limit`・`offset`・`join`・`joinParams`・`group`・`append`・`tableName`・`cte` が、SQL に出ていなかった。エラーは出ない。`forUpdate` を指定して読んでから更新する処理は、行のロックが無いまま動くので、同時の更新で片方が消える場合がある。0.19.0 から起きる。

- これらの指定が、`find()` と同じく SQL に出る。指定が無い時と、`select`・`order` だけの時の SQL は変わらない。
- **替わる動き**: これまで落ちていた指定が効くので、返る行が替わる。例: `User.findById({ values: [[1], [2], [3]] }, { limit: 1 })` は、これまで 3 件、これからは 1 件を返す。
- **替わる動き**: `forUpdate`・`forShare` を指定した `findById()` は、書き込み用の接続で読む（`find()` と同じ）。
- **替わる動き**: `forUpdate` と `forShare` を両方渡すと失敗する（`find()` と同じ）。これまでは両方とも無視していた。
- **替わる動き**: SQLite の `findById()` に `forUpdate`・`forShare` を渡すと、文を送る前に失敗する。SQLite には行のロックが無い。書き込みのトランザクションの始め方で守る。
- モデルに宣言した `order` と `group` は、これまでどおり `findById()` には付かない。
- MySQL と SQLite で、主キーが 2 列以上のモデルの `select`・`group` に、主キーの列を名前だけで書くと、これまでどおり失敗する（列があいまい）。表の名前を付けて書く: `join` も `tableName` も無い時は `t.id`、`join` が在る時は `items.id`（モデルの表の名前）。`tableName` を指定した時は、名前だけで書ける。
- `tableName` で表に別名を付けて `join` する時、主キーと同じ名前の列が JOIN した表に在ると、列があいまいで失敗する（`find()` と同じ）。`tableName` を指定しなければ失敗しない。

### Fixed: `QUERY` のモデルの `findById()` が、`QUERY` でなく、モデルの名前の表を読む（TypeScript、全部の DB）

`QUERY` を持つモデルと同じ名前の表が在ると、エラーなしで、その表の行を返していた。無い時は、表が無い失敗になっていた。`find()` と同じく、`QUERY` の行を読む。

### Fixed: `QUERY` のモデルや `cte` の読みで、`forUpdate` が効かないのにエラーにならない（TypeScript、PostgreSQL・MySQL）

データベースは、文の `FOR UPDATE`・`FOR SHARE` を、その文が直に読む表の行にだけ使い、`WITH` などの内側の表の行はロックしない。このため、`QUERY` のモデルの `find()`・`findOne()`・`reload(true)` と、`cte` の名前を `tableName` に書いた読みは、ロックを指定しても、ロックが無いまま動いていた。

- **替わる動き**: これらの読みに `forUpdate`・`forShare` を指定すると、文を送る前に失敗する。`findById()` も同じ。直し方は 2 つ: 元の表のモデルで先に行をロックする（`await User.find([[User.id, ids]], { forUpdate: true })`）か、`QUERY` の SQL の中に `FOR UPDATE` を書く。
- 表のモデルの読みと、SQL の中に `FOR UPDATE` を書いた `QUERY` の動きは変わらない。
- `bc generate` に渡す宣言で、`view` と `lock` を一緒に書いた読みは、生成する時に失敗する（5 言語）。生成済みのコードは変わらない。ロックは効いていないので、書き方を直して生成し直す。

### Fixed: PostgreSQL の `BIT(n)` の列を数と宣言すると、違う数で読む（TypeScript の DBModel）

- `BIT(n)` の列を `@column.bigint()`・`@column.number()` と宣言して読むと、ビットの文字を 10 進の数として読んでいた（値 5 が 101 になる）。ビットの表す数で読む。`@column.boolean()` は、`BIT(1)` の 1 を `true`、0 を `false` で読む。`@column.text()`・`@column.decimal()` の列と、`execute()` の行は変わらない。
- 効くのは `DBModel` の読みだけである。生成コードの読みは、2.3.16 と同じくエラーになる。
- 書く時は、これまでと同じく `@column.text()` で宣言し、ビットの文字を渡す（数と宣言したまま書くと、データベースの失敗になる）。
- **替わる動き**: `VARBIT` の列とビットの配列を、数・真偽値か、その一覧（`intArray()` など）と宣言したモデルは、読むと失敗する。これまでは、ビットの文字を 10 進の数として返していた。その列を `@column.text()` で宣言する。列を指定しない `find()` も失敗する。

### Fixed: MySQL の時差の付いた日時の一覧

- MySQL で、`@column.datetime()` と宣言した列に、時差の付いた日時の文字を一覧で渡した時の結果を正しくした（`DBModel`）。

### Changed

- `pgTimeAfter()`・`sqliteTimeAfter()`・`mysqlTimeAfter()` の単位と、`@hasMany` の `limit`（MySQL・SQLite。親ごとの件数）に、決まった値だけを受け付けるようにした（TypeScript）。単位は、型に在る 4 つの語（大文字と小文字は区別しない）、`limit` は 0 以上の安全な整数。受け付けない値は、文を送る前に失敗する。
- `pgDayAfter()` に 2 つ目の引数（間隔）を渡した時の返り値は、`DBImmediateValue` でなく `DBDynamicValue` になる。使える間隔は変わらない。
- 接続の設定（`charset`・`queryTimeout`・`searchPath`）には、外から受け取った値を渡さない。

### Documentation

- SQLite の文字の列（`TEXT` で作った `DECIMAL` の列など）に数を書くと、15 桁になる。桁を残すには、文字で渡す。

## [2.3.16] - 2026-12-28

### Fixed: 1 つの値の代わりに一覧やオブジェクトが渡ると、指定していない行に当たる場合がある（TypeScript、全部の DB）

2.3.15 で断るようにした書き方のほかに、エラーにならずに `find`・`update`・`delete` が指定していない行に当たる書き方が残っていた。外から受け取った値を、型を確かめずに条件へ渡している場合は、2.3.16 に上げる。

- 一覧が渡った時: 値 1 つの所の `dbCast()`・`dbUuid()`・`new DBToken()`、複合の鍵の条件（`[[User.tenant_id, User.id], [[1, v]]]`）と `dbTupleIn()` の組の中、副問い合わせ（`inSubquery()`・`notInSubquery()`・`exists()`・`notExists()`）の条件の `dbIn()`・`dbCastIn()` の一覧の中。
- JOIN した表の列を、列のまま条件に書く時（`[Note.name, [v]]`、`sql` の中の `${Note.name}`・`${sql.ref(Note.name)}`）の、一覧とオブジェクト。2.3.15 は、型の分からない列として通していた。
- オブジェクト（JSON の本文などから来る `{ … }`）か関数が渡った時: 条件に書いた値の全部。文字にした物と比べていた。

どちらも、SQL を送る前に `TypeError`（`a list is no value of a column (in '…')`、`an object is no value …`、`a function is no value …`）で失敗する。`dbCast()` は、書き込みの値でも同じになる。

- 配列の列と JSON の列に、一覧やオブジェクトを渡す動きは変わらない。列の型が分からない条件も変わらず、オブジェクトと一覧を通す。`@column.custom()`・`@column.passthrough()` の列、ほかの表の列を文字で書いた条件（`['notes.name = ?', v]`）、関数の名前を含む条件がこれに当たる。外からの値は、渡す前に型を確かめる。
- 配列か JSON の型への `dbCast()`（`dbCast(tags, 'text[]')` など）に一覧を渡す動きは、PostgreSQL と SQLite では変わらない。MySQL では、ドライバーが一覧を値の並びとして送るため、型によらず断る。
- 条件に一覧を渡す動き（`[[User.id, [1, 2]]]`・`dbIn([1, 2])` は `IN`）は変わらない。
- Go・Rust・Python・PHP の動きは変わらない。生成コードの作り直しは要らない。

### Fixed: MySQL で、文字の列に数か真偽値を渡すと、合っていない行に当たる（TypeScript）

文字の列と UUID の列（`@column.text()`・`@column.uuid()`）の条件に数か真偽値が渡ると、MySQL は列の文字を数に直して比べていた。`0` と `false` は数字で始まらない値の全部に、`7` は `'7abc'` にも当たった。外から受け取った値を、型を確かめずに条件へ渡している場合は、2.3.16 に上げる。

- 整数と真偽値は、文字にして送る（真偽値は、MySQL が書く時と同じ `1`・`0`）。条件の `=`・`IN`・不等号・`BETWEEN`・`LIKE`、複合の鍵、副問い合わせ、JOIN した表の列、`findById()`・`updateMany()` の鍵、`dbCast(v, 'char')`・`dbUuid(v)` で同じになる。
- **替わる動き**: `[User.code, 7]` は、`'7'` の行にだけ当たる。これまでは、`'07'` と `'7abc'` の行にも当たっていた。数の書き方の違う値を引くには、`` sql`${User.code} + 0 = ${7}` `` のように、数の比べと分かる形で書く。
- **替わる動き**: `ENUM` の列を `@column.text()` で宣言している時、`[Item.kind, 1]` は、1 番目の値の行でなく、値が `'1'` の行に当たる。
- **替わる動き**: 文字の列に、文字でなく数を、整数と小数を混ぜた `createMany()` で書いた行は、`'7.000000…'`（小数が 30 桁）の形で保存されている。この行は `[User.code, 7]` では当たらなくなり、`<>`・`NOT IN` では残る側になる。上の `+ 0 =` の書き方なら当たる。文字の列には文字を書く。
- 書き込む値、数の列の条件、PostgreSQL と SQLite の動きは変わらない。小数は、これまでどおり数として比べるので、`0.5` は `'0.5abc'` の行にも当たる。
- 列を関数で包んだ条件（`['LOWER(name) = ?', v]`）と、ほかの表の列を文字で書いた条件は、列の型が分からないので変わらない。外からの値は、渡す前に型を確かめる。
- 宣言した endpoint から生成したコードは変わらない。生成したコードには、宣言した型の値を渡す。外からの値は、渡す前に型を確かめる。

## [2.3.15] - 2026-12-28

### Fixed: 1 つの値の代わりに一覧が渡ると、指定していない行を読み書きする場合がある（TypeScript、PostgreSQL・MySQL）

外から受け取った値を、型を確かめずに鍵や条件へ渡している場合は、2.3.15 に上げる。

- `updateMany`・`createMany`（`onConflict` を含む）の鍵か値に一覧が渡ると、PostgreSQL で、指定していない行を書き替えるか、書いていない行を足す場合があった。`findById` の鍵に一覧が渡ると、指定していない行を読んだ。
- 条件の一覧の中に一覧が渡ると（`[[User.id, [v]]]` の `v` が一覧の時）、MySQL で、`find`・`update`・`delete` などが中の一覧の行にも当たった。`sql` で書いた条件（``sql`${User.id} IN (${[v]})` ``）は、PostgreSQL でも同じだった。

これらは `TypeError`（`a list is no value of a column (in '…')`）で、SQL を送る前に失敗する。次の場合は、これまでどおり DB が型の違いで断るか、一覧がその行の値として書かれる。ほかの行は変わらない。

- 型の決まらない列（`@column.number()`・`@column.custom()` など）への `createMany` と、`updateMany` の値

一緒に、PostgreSQL の `createMany` の別の不具合も修正した。型の決まらない列（`@column.custom()` など）に、オブジェクトの一覧を JSON の値として書くと、渡した数より多い行が入る場合があった。渡した行のとおりに書くようにした。この書き方を使っていた場合は、書いた表に余分な行が無いかを確かめる。

配列の列と JSON の列に一覧を書く動き、条件に一覧を渡す動き（`[[User.id, [1, 2]]]` は `IN`）は変わらない。Go・Rust・Python・PHP の動きは変わらない。生成コードの作り直しは要らない。

### Fixed: 条件の値の中に一覧が渡ると、その一覧の文字と比べ、指定していない行に当たる（TypeScript、SQLite・PostgreSQL）

条件の値の 1 つに一覧が渡ると（``[sql`${User.age} < ?`, [v]]`` の `v` が一覧の時）、列は、その一覧の文字と比べられた。エラーにならず、`<>`・`NOT IN`・`<`・`BETWEEN` などの `find`・`update`・`delete` が、指定していない行に、全部の行に当たる場合もあった。外から受け取った値を、型を確かめずに条件へ渡している場合は、2.3.15 に上げる。

- 数・文字・日時・真偽・UUID などの型を宣言した列では、SQL を送る前に `TypeError`（`a list is no value of a column (in '…')`）で失敗する。`IN` の一覧、`?` が 1 つの条件、`?` が 2 つ以上の条件（`BETWEEN` など）と、`sql` に埋めた値で同じになる。
- 配列の列（`@column.stringArray()` など）と `@column.json()` の列は、一覧と比べられるので、変わらない。
- 列の型が分からない条件も変わらない。`@column.custom()`・`@column.passthrough()` の列、モデルの列と表の名前でない語（関数の名前、ほかの表の列など）を含む条件、`execute()`・`query()` に渡す SQL がこれに当たる。外からの値は、渡す前に型を確かめる。

MySQL の動きは、`?` が 2 つ以上の条件（`BETWEEN` など）で失敗するようになった事を除いて、上の「1 つの値の代わりに一覧が渡ると」の項目のとおり。

### Fixed: 条件に 2 つ以上の値を渡した時、その中の SQL の値が、SQL でなく文字の値として扱われる（TypeScript、全部の DB）

条件の一覧か、値を 2 つ以上埋めた `sql` の条件に、`dbRaw()`・`dbNow()`・`dbNull()`・`dbDynamic()`・`dbCast()` などの SQL の値を入れると、その値は SQL として実行されず、どの行とも合わない文字として比べられていた。エラーにならず、違う行に当たった。

- `IN` は、SQL の値に合う行を返さず、更新も削除もしなかった。
- `NOT IN` は、除くはずの行を返し、更新・削除した。
- `sql` の条件 1 つに値を 2 つ以上埋めた書き方（``sql`${User.age} > ${15} AND ${User.id} <> ${dbRaw('2')}` ``、``sql`${User.age} > ${15} AND ${User.created_at} < ${dbNow()}` ``）は、どの DB でも、残すはずの行も返し、更新・削除する場合があった。PostgreSQL と MySQL では、数や日時の列だと、DB が型の違いで断る事が多い。
- `BETWEEN` の端に入れると、どの DB でも、範囲の違う行に当たる場合があった。
- 複合キーの `IN` と、副問い合わせの条件の一覧でも同じだった。
- `dbCast()` の値に渡した SQL の値（`dbCast(dbRaw('…'), 'text')`）と、`litedbmodel/scp` の `compileWhere`・`compileSelectMakeSQL` に渡した一覧（SQLite・MySQL）でも同じだった。

どの書き方でも、SQL の値を SQL として実行するようにした。値 1 つの所に入れた `dbIn()`・`dbTupleIn()`・副問い合わせの条件は、値ではないので、SQL を送る前に `TypeError`（`a list is no value of a column (in 'dbIn()')`）で失敗する。`dbIn()`・`notIn()`・`sql` で書いた一覧と、型を宣言した列の一覧（これまでは失敗する場合があった）でも同じになる。これらの書き方で更新・削除していた場合は、結果を確かめる。一覧でない 1 つの SQL の値（`[[User.name, dbRaw('…')]]`）の動きは変わらない。

### Fixed: 鍵と `updateMany` の値に渡した SQL の値が、文字の値として使われる（TypeScript）

`dbRaw()` などの SQL の値を次の所に渡すと、SQL として実行されず、エラーにもならなかった。SQL を送る前に `TypeError`（`an SQL value such as dbRaw() is not taken here (in '…')`）で失敗するようにした。

- PostgreSQL の `updateMany` の値: 列に `{"value":"…","operator":"="}` という文字が書かれる場合があった。この書き方を使っていた場合は、書いた列を確かめる。
- `updateMany` の鍵（SQLite・PostgreSQL）: その行が更新されなかった。MySQL では更新され、これまでどおり使える。ただし `returning: true` の時は、返る鍵にその行が無かったので、失敗するようにした。
- `findById` の鍵: その行が返らなかった。

`create`・`createMany`・`update` の値と、MySQL・SQLite の `updateMany` の値は、これまでどおり SQL の値を書ける。

### Fixed: JSON の列に渡した SQL の値が、JSON の値として書かれる（TypeScript、全部の DB）

`@column.json()` の列に `dbRaw()` などの SQL の値を渡すと、`create`・`createMany`・`update`・`updateMany` は、SQL として実行せず、`{"value":"…","operator":"="}` という JSON を書いた。ほかの列と同じに、SQL として書くようにした（PostgreSQL の `updateMany` は、上のとおり失敗する）。`dbNull()` も同じで、どの DB でも、NULL でなく `{"value":"NULL","operator":"IS"}` が入った。この書き方を使っていた場合は、書いた列を確かめる。

`@column.text()`・`@column.uuid()` などの列で、SQL の値が `received an object` で失敗していた書き方も、SQL として書けるようになった。

### Fixed: `sql` で作った物を値として渡すと、文字の値として使われる（TypeScript、全部の DB）

``sql`…` ``（`sql.ref()`・`sql.raw()` を含む）で作った物を、値・鍵・条件の値として渡すと（``[User.settings, sql`…`]``、``[sql`${User.name} <> ?`, sql`UPPER('ada')`]``）、SQL として実行されず、`{"_tag":"SqlFragment",…}` という文字が書かれるか、その文字と比べられた。エラーにならず、`<>`・`NOT IN` の `update`・`delete` は、指定していない行に当たった。

SQL を送る前に `TypeError`（`what sql makes is no value: write it in the sql, or use dbRaw() (in '…')`）で失敗するようにした。値の所に SQL を書く時は `dbRaw()` を使う。`sql` の中に埋める書き方（``sql`${User.name} <> ${sql`UPPER('ada')`}` ``）は変わらない。この書き方を使っていた場合は、書いた列と、更新・削除した行を確かめる。

### Security

- Rust の `livedb` の feature の tokio の下限を 1.54.1 に引き上げた（RUSTSEC-2026-0384 の修正版。1.54.0 の `time::Interval` の競合状態）。1.53 系を使っている場合は、1.54.1 以上に上がる。

## [2.3.14] - 2026-12-27

### Fixed: TypeScript のトランザクション

- トランザクションの途中で middleware を外すと、その後の文がトランザクションに入らない場合がある不具合を修正した（PostgreSQL・MySQL）。トランザクションの間は、始めた時の接続で全部の文を流す。直した版に上げるまでは、トランザクションの途中で middleware を外さない。

Go・Rust・Python・PHP の動きは変わらない。生成コードの作り直しは要らない。

## [2.3.13] - 2026-12-27

**生成コードで条件が効かない場合がある不具合と、`SKIP` を渡した条件が省かれない不具合を修正した。`bc generate` の生成コードを使用している場合は、2.3.13 で生成し直す。版を上げただけでは、生成済みのコードは替わらない。**

### Fixed: 生成コードで、モデルや middleware の条件が効かない場合がある

次の宣言は、生成の時に場所を示して失敗するようにした（Go・Rust・Python・PHP・TypeScript の生成で同じ）。`DBModel` を直接使う場合の動きは変わらない。

- 関連の `where`・`order` とモデルの `filter` で、値や並びを宣言に直接書いていないもの（変数・プロパティ・関数の結果・名前付きの定数。`as const` を付けた定数も含む）。値は直接書く。呼ぶたびに替わる値は、関連の相手のモデルを読む endpoint を別に宣言し、`where` に `param` で書く。`filter` の値は、`filter` から外して各 endpoint の `where` に `param` で書くこともできる（`updateMany`・`deleteMany` には `where` が無いので、`update`・`delete` を宣言する）。
- モデルに既定の `order` が在り、読みの endpoint に `order` を書いていないもの。生成コードは、モデルの既定の `order` を使わない。endpoint に `order` を書く。
- `QUERY` を持つモデルで、読みの endpoint に `view` を書いていないもの、書き込みの endpoint に使うもの、関連の相手にするもの。読みは `view` に同じ問い合わせを書き、書き込みは表のモデルに書く。
- 生成の時に `DBModel.use` で登録されている middleware が、endpoint の操作の hook を持つ場合（読みは `find`・`findOne`・`findById`、書き込みは同じ名前の hook、`deleteMany` は `delete`）。生成コードは middleware のメソッドの hook を通らないので、hook で足している条件は宣言の側に書く。生成の後に登録する middleware と、アプリの起動の時だけ登録する middleware は、生成の時に見えないので失敗しない。

これまで正しく動いていて、失敗するようになる書き方と、書き替え方:

- `where`・`filter` に名前付きの定数や日時の定数を使っている: 値を直接書く。
- 既定の `order` を持つモデルの読みを、並びを決めずに宣言している: endpoint に `order` を書く。
- 記録や計測だけをするメソッドの hook を、生成の台本が読み込む所で登録している: `DBModel.use` を生成の後にする。
- 名前を短くした（minify した）コードから生成している: 短くする前のコードから生成する。

### Fixed: `SKIP`

- `inSubquery`・`notInSubquery`・`exists`・`notExists` の中の条件に `SKIP` を渡すと、その条件が省かれず、対象の行が替わっていた（PostgreSQL・MySQL）。ほかの条件と同じに省くようにした。読みと書きの両方に当たる。中の条件が全部 `SKIP` の副問い合わせは、条件の無い副問い合わせになる。
- 値の中に `SKIP` を置いた書き方（`sql` の埋め込み、一覧や配列の要素、`dbIn`、`withQuery` と `execute` の引数、`findById` の鍵、配列の列に書く値）は、文を送る前に例外になるようにした（TypeScript の `DBModel`。宣言に書いた場合は、生成の時に例外になる）。これまで実行できていた書き方も例外になる。条件を省く場合は値がある時だけ条件を書き、一覧と引数は `SKIP` を含めずに組み立てる。

### Changed: 別のデータベースのトランザクションの入れ子

- Go・Python・PHP・Rust の実行部と、TypeScript の `litedbmodel/scp` の `transaction`: あるデータベースのトランザクションの中で、接続の名前を指定して別のデータベースのトランザクションを開くと、失敗するようにした。同じ接続の名前を指定した場合と、名前を指定しない場合は、これまでどおり外側のトランザクションに加わる。同じデータベースを指す別の名前の接続でも失敗するので、同じ名前を使うか、名前を指定しないで開く。2 つのデータベースに書く場合は、トランザクションを入れ子にせず、順に開く。TypeScript の `DBModel` の動きは変わらない。

## 2.3.12 以前

2.3.12 までの変更は [v2.3.12 の CHANGELOG](https://github.com/foo-ogawa/litedbmodel/blob/v2.3.12/CHANGELOG.md)、
1 系の保守版の変更は [v1.x の枝の CHANGELOG](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/CHANGELOG.md) にあります。
