# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/).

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

探し方: `DECIMAL` と `BIGINT` の列を次の SQL で出し、モデルの宣言と見比べる。

```sql
SELECT table_name, column_name, column_type FROM information_schema.columns
WHERE table_schema = DATABASE() AND data_type IN ('decimal', 'bigint')
ORDER BY table_name, ordinal_position;
```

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

```sql
-- SQLite
SELECT id FROM files WHERE typeof(content) = 'text';
-- MySQL
SELECT id FROM files WHERE content LIKE '{"data": [%"type": "Buffer"}' OR content LIKE '{"0": %}' OR content = '{}';
-- PostgreSQL
SELECT id FROM files WHERE substring(content FROM 1 FOR 5) = convert_to('{"0":', 'UTF8') OR content = convert_to('{}', 'UTF8');
```

2. 見つけた行を読み、次の関数で戻した値を `update()` で書く。

```ts
import { isDeepStrictEqual } from 'node:util';

function restore(value: unknown): Buffer {
  const saved = JSON.parse(Buffer.isBuffer(value) ? value.toString() : String(value));
  const bytes = Buffer.from(saved?.data ?? Object.values(saved ?? {}));
  const written = [bytes, Uint8Array.from(bytes)].map((b) => JSON.parse(JSON.stringify(b)));
  if (!written.some((w) => isDeepStrictEqual(w, saved))) throw new Error('前の版が書いたバイト列ではありません');
  return bytes;
}
```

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
