# Specification

<!--@embedoc:explanation id="DOC-13"-->
The rules litedbmodel guarantees: the design items of the SSOT (`ssot/design`). An item names the tests that check it, and shows as its example the part of a test that is marked as one, where there is one.
<!--@embedoc:end-->

<!--@embedoc:spec_rules files="ssot/design/design-item.yaml,ssot/design/decision.yaml"-->
## API-1 — The public names of each language

The public names of a package are the names its user writes, and the types that appear in the arguments and the results of its public functions; the API reference of each language (`docs/api`), generated from the sources, lists them. TypeScript `litedbmodel` exports no name that is not public, but for the types the declarations of a user's project need (`declaration: true`), and those marked as internal for the code the package is built from; the entry points `litedbmodel/drivers`, `litedbmodel/scp` and `litedbmodel/eslint-plugin` are public. Go and Rust: `DBModel`, `Middleware`, the transaction function and `TransactionOptions`, the middleware functions and `Logger`, the raw SQL functions, `SqlFailure` with the error types, the types of the configuration, the drivers (in PHP the `\PDO` the application opens) and the pool factories, `ExecutionContext` and `LogReceiver`; a name that is used only by generated code cannot be imported, or is in the module generated code imports, and in Rust one the tests of the repository use is in a module hidden from the documentation, which makes no promise. Python and PHP: the same, and the binding a generated module is called under, `with_leaf_transport()` of `litedbmodel_runtime` and `Leaves::withTransport()`, given a connection or an `ExecutionContext`; their other names stay in the submodules, out of the `__all__` of the package, and in the namespaces, marked `@internal`, and may change in any version. The parts below the public API, such as the leaves, a connection given by the application and the fields of `SqlFailure`, take the types and the field names of the generated code.

Applies to: ts, go, python, php, rust

- API-1-01: The names a user can import in each language are those its API reference lists.
- API-1-02: A model of the user exported with `declaration: true` compiles against the published package.

Verified by:

- `go/litedbmodel_runtime/public_names_test.go`
- `php/tests/PublicNamesTest.php`
- `python/tests/test_public_names.py`
- `python/tests/test_select_star.py`
- `rust/litedbmodel_runtime/tests/doc_examples.rs`
- `rust/litedbmodel_runtime/tests/function_leaves.rs`
- `test/unit/ConsumerDeclarations.test.ts`
- `test/unit/decorators.test.ts`
- `rust/litedbmodel_runtime/tests/public_names.rs`

## BC-1 — What litedbmodel asks of behavior-contracts

litedbmodel uses behavior-contracts only through its public command line (`bc generate`), TypeScript sources written in its language specification, and leaf declarations, and imports only the public entries `behavior-contracts` and `behavior-contracts/runtime`; it uses no internal function or type of behavior-contracts, and what behavior-contracts does not provide is done in the leaves of litedbmodel. The npm package has it as a peer dependency, so that one copy is installed.

Applies to: ts

- BC-1-01: No source imports a path of behavior-contracts outside its public entries.

Verified by:

- `test/scp/lower.test.ts`

## BENCH-1 — The benchmark of generated code

The benchmark runs the same operations on the same data with the generated code and with hand-written code of each language, and its table is generated from the measured results.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- BENCH-1-01: The record of a run has the result of each language, with the generated code and with hand-written code, and the table is the one made from it.

Verified by:

- `php/tests/OrmBenchNativeTest.php`
- `python/tests/test_orm_bench_native.py`
- `test/parity/v1-sql-golden.test.ts`
- `test/unit/BenchGeneratedSide.test.ts`
- `test/unit/BenchmarkChart.test.ts`

## BENCH-2 — Three benchmark layers

The benchmark runs in three layers and in every language: Layer 1 replaces the leaves with functions that return fixed rows and compares the generated code with hand-written code; Layer 2 fakes only the communication of the driver and includes the leaves and the conversion. Layer 1 runs four cases, one row, a list, a create and a batch create, of a model without relations; Layer 2 runs these on the models of the published benchmark, and a relation by a single key and one by a composite key, whose rows are all read. The rows of a relation are put together by the leaves, not by the generated code, so that their cost is seen in Layer 2. The comparisons that run on the database (Layer 3, the comparison of libraries and the comparison of languages) run all the 19 operations the published benchmark runs. Each layer reports the time of one call and the number and size of allocations, and the generated and the hand-written code do the same work, including the type checks of the declared columns and the handling of failures. The report says of each gap that remains whether it is within the error of the measurement or which processing of the contract it comes from. In the comparisons that run on the database, a read of the relations of many parents reads another number of parents each time, 50 to 150: the numbers are made once from a fixed seed and kept in one file of the repository, and every library, language and database, and the hand-written code, reads the same number at the same turn. Layers 1 and 2 keep their numbers fixed.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- BENCH-2-01: The benchmark report has the three layers for each language.

Verified by:

- `test/unit/BenchGeneratedSide.test.ts`

## BENCH-3 — The comparison benchmark with other ORMs

The benchmark of the libraries runs litedbmodel in its two execution modes `runtime` and `codegen`, hand-written code on the driver, Prisma, Kysely, Drizzle and TypeORM on PostgreSQL, MySQL and SQLite, each other library written only in its own API, and every table and the chart of `docs/BENCHMARK.md` are regenerated from `benchmark/results/benchmark-results.csv`, the results of a run on PostgreSQL. What is compared is the SQL a library makes from its usual API; a form whose SQL the user has tuned by hand, or in which the user puts several statements together and joins their results, is not in it. The results are shown in three groups: hand-written SQL on the driver, the base the others are measured against; the query builders, Kysely and Drizzle; and the high-level ORMs, Prisma, TypeORM and litedbmodel in both of its modes. Whether an operation of a library, litedbmodel included, is measured with prepared statements follows from the SQL texts it sends over the numbers of BENCH-2, which are counted: with them when the text is the same whatever the number of rows, without them when it changes with it, or when the API or the version of the library has none for the operation. A table beside the results says for each operation and library which of these it is, and how many texts were sent. It shows what a user gets from the usual API of each library. An operation for which a library reads the relations in another way than litedbmodel, such as in one statement that aggregates them as JSON, is marked and points to BENCH-4; no target of litedbmodel is set on it.

Applies to: ts · postgresql, mysql, sqlite

- BENCH-3-01: The record of a run has the result of every library, and the tables and the chart are those made from it.

## BENCH-4 — The comparison of the ways to read relations

Two hand-written programs on the same driver read the same data into the same form: one reads the relations level by level, one statement for each, as litedbmodel does, the other in one statement that aggregates them as JSON. The record has, for both, the time the database takes, the number of round trips, the amount sent, the time from the receipt to the result, the amount read when only the first level, two levels or all of them are used, and the time with 0, 0.5 and 2 milliseconds added to a round trip. It names no library, and is the ground of a decision of the design, not a target: litedbmodel reads level by level, so that a relation that is not used is not read. The weight of the code of a library is told apart from this: it is the difference between the library and hand-written code that sends the same SQL and gives the same form (BENCH-2), for another library too.

Applies to: ts · postgresql, mysql, sqlite

- BENCH-4-01: The record of a run has the values named here for both ways of reading.

## CI-1 — Every database with every driver

The tests of a change run in each language on PostgreSQL, MySQL and SQLite, with every driver the language supports, as the values list them; a combination the CI does not run is a defect of the CI.

Applies to: file · postgresql, mysql, sqlite

- CI-1-01: The workflows run the tests of each language on each listed database and driver.

## CI-2 — Files the repository holds

The index holds only the files committed on purpose; a change that adds build output, an executable, a file the ignore rules cover or a misnamed file fails the check.

Applies to: ts

Verified by:

- `test/unit/RepositoryScripts.test.ts`

## CI-3 — Every TypeScript tree is type-checked

The TypeScript files under `src/`, `test/`, `benchmark/` and `embeds/` are type-checked by a tsc project; a file of those trees that no project covers fails the check.

Applies to: ts

Verified by:

- `test/unit/RepositoryScripts.test.ts`

## CI-4 — Format and lint of hand-written code

The hand-written Go files are checked with gofmt, every crate under `rust/` with `cargo fmt --check` and `clippy -D warnings`, and the TypeScript sources under `src` with ESLint; the Go code generated by bc is exempt from gofmt, and the Rust code generated by bc is checked by `cargo fmt --check` and clippy except the items bc marks `#[rustfmt::skip]`.

Applies to: ts, shell

## CI-5 — One local command for every CI gate

`npm run verify` runs locally the gates the pull-request workflows run, and fails before running anything when a gate of the workflows is missing from its list.

Applies to: ts

Verified by:

- `test/unit/RepositoryScripts.test.ts`

## COL-1 — The family decides the type of a column

The `@column.*` family of a property decides both the TypeScript type to declare and the value a read returns; nothing is read from the type annotation or from decorator metadata.

Applies to: ts · postgresql, mysql, sqlite

- COL-1-01: The same model source gives the same column types under tsc, esbuild, tsx and vite, with either decorator protocol.
- COL-1-02: The same model compiles and runs under both protocols with no other compiler setting.

Verified by:

- `test/integration/DeclaredTypeContract.test.ts`
- `test/scp/decorator-adapter.test.ts`
- `test/unit/UuidCast.test.ts`
- `test/unit/decorators.test.ts`
- `test/unit/decorator-protocols.test.ts`

## COL-2 — The value each family reads back

`text` returns the driver string, `float` a number, `decimal` the exact decimal string, `boolean` a boolean, `bigint` a bigint, `datetime` the textual form of the column (with the offset when the column carries one, never a shifted `Date`), `date` a `YYYY-MM-DD` string, `uuid` the UUID string, `json` the parsed value, the array families an array of their element, and `passthrough` the driver value unchanged. There is no family `number`: it does not say which numbers the column holds, and declaring it is an error that names the three to use. On SQLite, a `decimal` column stored as text keeps every digit of a value given as a string; SQLite itself writes a number into such a column with 15 significant digits. The values of Go, Python, PHP and Rust are those of GEN-12.

Applies to: ts · postgresql, mysql, sqlite

- COL-2-01: A value read through each family has the form the family declares.

Verified by:

- `test/integration/ArrayColumns.test.ts`
- `test/scp/coverage-outtype.test.ts`
- `test/unit/TypeCast.test.ts`
- `test/examples/api-dates.test.ts`
- `test/integration/DatetimeArrays.test.ts`
- `test/integration/DeclaredTypeContract.test.ts`
- `test/integration/LeafValues.test.ts`
- `test/integration/Mysql.test.ts`
- `test/integration/PgValues.test.ts`
- `test/integration/PhaseF2ReadContract.test.ts`
- `test/integration/Postgres.test.ts`
- `test/integration/SkipPattern.test.ts`
- `test/integration/Sqlite.test.ts`
- `test/unit/StoredValues.test.ts`
- `test/unit/decorators.test.ts`

## COL-2-1 — Decimals on SQLite

SQLite stores no fixed-precision type, so a `decimal()` column reads back the text of the number SQLite holds, which may be rounded.

Applies to: ts, go, python, php, rust · sqlite

Verified by:

- `test/integration/DocumentedBehavior.test.ts`

## COL-3 — One exact integer type

An integer column of any width reads back as a `bigint`, without rounding, and a write to it takes a `bigint`, or a `number` that is an integer up to 2^53, which is the same integer. On SQLite an integer of a column with no declared type, such as a `passthrough` column or a column of raw SQL, is a number when a number holds it, and otherwise its digits in a string. In Go, Python, PHP and Rust it is the 64-bit integer of GEN-12.

Applies to: ts · postgresql, mysql, sqlite

- COL-3-01: A value beyond the safe range of a JavaScript number round-trips unchanged.
- COL-3-02: A `Date` written to a datetime column is stored as its instant, and the text of a day in a date column as that day; a `Date` given for a date column fails.

Verified by:

- `go/litedbmodel_runtime/list_floats_test.go`
- `php/tests/FloatTextTest.php`
- `php/tests/ListFloatsTest.php`
- `python/tests/test_statement_leaves.py`
- `rust/litedbmodel_runtime/tests/large_floats_sqlite.rs`
- `test/integration/BatchSameAsAlone.test.ts`
- `test/integration/BoundColumns.test.ts`
- `test/integration/DecimalKeys.test.ts`
- `test/integration/ListsInOr.test.ts`
- `test/integration/LostValues.test.ts`
- `test/integration/MysqlListsAsOne.test.ts`
- `test/integration/MysqlNumbers.test.ts`
- `test/integration/MysqlTupleList.test.ts`
- `test/integration/MysqlUnknownColumn.test.ts`
- `test/integration/NamedLists.test.ts`
- `test/unit/SqliteStatements.test.ts`
- `test/unit/ValueLists.test.ts`
- `test/integration/DeclaredTypeContract.test.ts`
- `test/integration/PgValues.test.ts`
- `test/scp/coverage-outtype.test.ts`
- `test/examples/api-dates.test.ts`
- `test/integration/DateColumns.test.ts`

## COL-4 — The type check of a value

A column takes the values of the type it is declared with, and any other value fails before the statement is sent, in a write and in a condition: nothing is converted for it. `text()` and `uuid()` take a text; `bigint()` a `bigint`, or a `number` that is an integer up to 2^53; `float()` a `number`, and an infinite one or `NaN` where the database has it; `decimal()` a text that writes a number, or a `bigint`; `boolean()` a boolean; `datetime()` a text or a `Date`; `date()` a text; `json()` what JSON has; `passthrough()` bytes or a text; and an array family a list of what its elements are. `null` is taken by each. A `json()` column is written and read, and not compared; an array is compared as a whole, or with a list of arrays, on PostgreSQL, and nowhere else; a boolean is not compared by order; and `LIKE` is of a `text()` column. A list of values, the ends of a `BETWEEN` and the keys of a write are checked one by one. The table is one constant, which `DBModel`, the generation of code and the comparison of two columns (REL-1, COND-5) read. The failure names the column, its family and the type given, and not the value. A value the caller converts (`dbCast()`, `dbUuid()`), SQL the caller writes (`dbRaw()`, `dbDynamic()`, `execute()`, `query()`), and a value that the text of a condition compares with no one column, such as `COUNT(*) > ?`, are the caller's, and are bound as they are. A name in such a text is a column of the model where it stands for one: in a subquery a name without a table is a column of what the subquery reads, and after a `::` stands a type; a value with a cast behind it (`?::bigint`) is one the caller converts. At compile time a value has the type its column reads; a column read as a string takes a `Date` and a `bigint` too, as the type of a property does not say which family declares it. A value typed `unknown` or `any` passes there. Conditions for a model that is not known yet are typed `CondsOf<typeof DBModel>`; conditions typed by a base class the application declares itself do not pass to `find`. In Go, Python, PHP and Rust the types of the arguments of a generated method have that part (GEN-11).

Applies to: ts · postgresql, mysql, sqlite

- COL-4-01: A value of another type than its column is a compile error, and a value typed `unknown` or `any` compiles.
- COL-4-02: Every kind of value given to a column of every family, in a write, an equality, a list, a list of several columns, a comparison by order and a key, is taken or fails as the table has it, and one that fails sends no statement.
- COL-4-03: An argument of a `@behavior` method whose type its column does not take fails the generation, with a message that names the column and the two types.

Verified by:

- `test/integration/WaysOfWriting.test.ts`
- `test/unit/written-forms.ts`
- `test/unit/decorators.test.ts`
- `go/litedbmodel_runtime/statement_leaves_test.go`
- `php/tests/StatementLeavesTest.php`
- `python/tests/test_statement_leaves.py`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `test/integration/JoinedColumns.test.ts`
- `test/integration/LostValues.test.ts`
- `test/integration/RelationKeys.test.ts`
- `test/unit/ValueTypes.test.ts`
- `test/scp/lower.test.ts`

## COL-5 — Column names and keys

A column is named after its property unless `columnName` is given. `primaryKey` marks the columns of the primary key, and `autoIncrement` a key the server assigns, which a write does not supply. A model that declares no primary key is treated as having a server-assigned `id`.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- COL-5-01: A property with another column name reads and writes that column, and the declared key identifies the rows.

Verified by:

- `test/integration/DocumentedBehavior.test.ts`
- `test/unit/UuidCast.test.ts`
- `test/unit/decorators.test.ts`
- `conformance/livedb-run.ts`
- `test/scp/conformance-documented.test.ts`
- `test/scp/conformance-vectors.test.ts`

## COL-6 — How written dates are serialized on PostgreSQL

A `Date` written to a `datetime()` column is sent as an ISO 8601 UTC string. A `date()` column takes the text of a day, which `formatLocalDate` and `formatUTCDate` give of a `Date` (COL-7): which day a `Date` is in depends on the time zone, which the caller says. In Go, Python, PHP and Rust a time is given as its text (GEN-12), and is sent as it is.

Applies to: ts · postgresql

Verified by:

- `test/integration/DatetimeTimezone.test.ts`

## COL-7 — Date strings for conditions

`formatLocalDate` gives the calendar date of a `Date` in the local time zone, and `formatUTCDate` in UTC, as `YYYY-MM-DD`.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- COL-7-01: Each function returns the calendar date of its time zone.

Verified by:

- `go/litedbmodel_runtime/statement_leaves_test.go`
- `php/tests/StatementLeavesTest.php`
- `python/tests/test_statement_leaves.py`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `test/unit/TypeCast.test.ts`
- `test/integration/DateColumns.test.ts`

## COL-8 — Value forms independent of the database

The value form of a declared column is the one its family maps to on every database and with every driver; the mappings of each language are the values of this specification and of GEN-12. On MySQL a `BIT(1)` column declared a boolean, and a `BIT(n)` column declared an integer, are read and written as the value they hold, in every language. On PostgreSQL they are read so; the database refuses a number written to one or compared with one, and takes the digits as a text. A `VARBIT` column and an array of bits are read as text, and fail where they are declared a number, a boolean or a list of them.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- COL-8-01: The same declared column gives the same value form on every database and in every language, except where the mapping states otherwise.

Verified by:

- `go/litedbmodel_runtime/leaf_transport_db_test.go`
- `go/litedbmodel_runtime/mysql_bit_livedb_test.go`
- `go/litedbmodel_runtime/pg_bit_livedb_test.go`
- `go/litedbmodel_runtime/query_test.go`
- `go/litedbmodel_runtime/sqldb_livedb_test.go`
- `go/litedbmodel_runtime/sqldb_test.go`
- `php/tests/FloatTextTest.php`
- `php/tests/MysqlNumbersLiveTest.php`
- `php/tests/PostgresBitLiveTest.php`
- `python/tests/test_driver_cells.py`
- `python/tests/test_mysql_bit_livedb.py`
- `python/tests/test_pg_bit_livedb.py`
- `rust/litedbmodel_runtime/src/livedb.rs`
- `rust/litedbmodel_runtime/tests/cell_values.rs`
- `rust/litedbmodel_runtime/tests/mysql_bit.rs`
- `rust/litedbmodel_runtime/tests/pg_bit.rs`
- `rust/litedbmodel_runtime/tests/read_leaves.rs`
- `rust/litedbmodel_runtime/tests/temporal_text.rs`
- `test/integration/BoundJson.test.ts`
- `test/integration/DatetimeArrays.test.ts`
- `test/integration/DatetimeTimezone.test.ts`
- `test/integration/MysqlBit.test.ts`
- `test/integration/PostgresBit.test.ts`
- `test/integration/SkipPattern.test.ts`
- `test/integration/ValueKeys.test.ts`
- `test/scp/emitter-cast.test.ts`
- `test/scp/leaves.test.ts`
- `test/scp/select-star.test.ts`
- `test/unit/TwoDialects.test.ts`
- `conformance/livedb-run.ts`
- `test/integration/ArrayColumns.test.ts`
- `test/integration/BigintArray.test.ts`
- `test/integration/DeclaredTypeContract.test.ts`
- `test/scp/conformance-vectors.test.ts`

## COL-8-1 — A column whose value has another type

When the database returns a value of another type than the one a column declares, TypeScript fails for an integer, a float (a NUMERIC or a DECIMAL of MySQL and PostgreSQL is a text of its digits), a datetime or a boolean column; a text, UUID or decimal column gives the text of the value, a date column the day of a number of milliseconds, and a passthrough column the value of the driver as it is. The other languages fail with a type mismatch. The whole number that a database gives as a text for a NUMERIC or a DECIMAL, as MySQL does for a `SUM`, is not another type for an integer column: it is read as the integer, in every language (COL-9). Nor is a text of digits, from a column of texts too, as a driver may give an integer so: it is read as the integer in every language. For a boolean column the texts `t`, `true` and `1`, and `f`, `false` and `0`, are read as the boolean in TypeScript for the same reason, and fail with a type mismatch in the other languages. An element of a NUMERIC array of PostgreSQL arrives as its text, and is read as the number it is.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/conformance/gen/sqlite/nullable_write_test.go`
- `php/tests/PostgresBitLiveTest.php`
- `php/tests/ReadLeavesTest.php`
- `php/tests/SelectStarTest.php`
- `python/tests/test_mysql_bit_livedb.py`
- `python/tests/test_pg_bit_livedb.py`
- `python/tests/test_read_leaves.py`
- `python/tests/test_select_star.py`
- `rust/litedbmodel_runtime/tests/mysql_decode.rs`
- `rust/litedbmodel_runtime/tests/select_star.rs`
- `test/integration/ArrayColumns.test.ts`
- `test/integration/BoundLists.test.ts`
- `test/integration/PostgresBit.test.ts`
- `test/scp/leaves.test.ts`
- `test/unit/StoredValues.test.ts`

## COL-8-2 — Integer and boolean parameters in PHP

In PHP, a parameter `false` is sent as a false value, 0 or the false of the database, not as an empty string. On MySQL every integer and boolean of a statement of the generated code is sent as a number, that of a condition too, as the other languages send it. In SQL written by hand (`DBModel::execute`, `DBModel::query`), an integer or a boolean that is by itself the value of a column — in a `SET`, a row of `VALUES`, a column of the `SELECT` of an `INSERT`, an `ON DUPLICATE KEY UPDATE`, or as what a `COALESCE`, `IFNULL`, `IF`, `CASE`, a `SELECT` in parentheses or an expression that gives its value back as it is (`NULLIF(?, NULL)`, `+?`, a `MAX`, `MIN` or `ANY_VALUE` of it alone) gives there — or an argument of a `CALL` is sent as a number, as the other languages send it. So is one that is a column of a derived table or a CTE whose name stands nowhere in the statement but where the column is defined, on the left of an assignment, in the column list of the `INSERT` and as the value written. It is sent as its text where its name stands anywhere else, has a character outside ASCII, is missing or is passed on under another, and where the table is made of anything but `SELECT`s joined by `UNION`, such as a `SELECT` in parentheses of a `UNION` or a `VALUES`. So is every column of the derived tables and the CTEs of a statement that has an `EXCEPT` or an `INTERSECT` in the `SELECT`s of a derived table or a CTE, or that has a `NATURAL JOIN`, a `t.*`, a `SELECT *` other than `EXISTS (SELECT * …)`, a `TABLE`, or an `ORDER BY` or a `GROUP BY` by number, since a number equals every text of a text column that reads as that number. Every other one is sent as its text: the value of a condition, of a `SET @a = ?`, and one inside another function or an operator among them; `CAST(? AS SIGNED)` makes it a number. The other languages do as COL-8 says without a rule of their own.

Applies to: php · postgresql, mysql, sqlite

Verified by:

- `php/tests/CellValuesTest.php`
- `php/tests/MysqlNumbersLiveTest.php`
- `php/tests/MysqlWritesTest.php`
- `php/tests/UserConnectionLiveTest.php`

## COL-9 — Types of computed values

A computed value has the type the database gives it: `COUNT(*)` is an integer everywhere, and the sums and averages follow the database, as the values say. That is the value of a column with no declared type; to read an integer there, the SQL casts it. A computed column of a model that is declared `bigint()` reads a whole number the database gives as a NUMERIC or a DECIMAL as the integer, in `DBModel` and in the generated code of every language; one with a fraction, or past 64 bits, fails.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `conformance/livedb-run.ts`
- `php/tests/CellValuesTest.php`
- `test/integration/DocumentedBehavior.test.ts`
- `test/scp/conformance-vectors.test.ts`

## COL-10 — Values a column refuses before the statement is sent

A value its column does not take (COL-4) fails before it is sent, with a message that names the family of the column and what it takes. An invalid `Date` (`new Date(NaN)`) is one, whichever way it is written. In Go, Python, PHP and Rust the type of the argument refuses it (GEN-11).

Applies to: ts · postgresql, mysql, sqlite

- COL-10-01: An invalid `Date` for a `datetime()` column fails in `create`, `update`, `createMany` and `updateMany`, and no row is written.

Verified by:

- `test/unit/StoredValues.test.ts`
- `test/integration/LostValues.test.ts`

## COND-1 — Tuple conditions

A `[column, value]` tuple is an equality on the column, an array value a membership in the list, and a null value an `IS NULL`. A value is a bound parameter, except a boolean, written as `= TRUE` or `= FALSE`, an empty list, written as a condition that matches no row, and the values of `dbRaw()`, `dbImmediate()` and `dbDynamic()`, which are written into the statement for trusted code only.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- COND-1-01: Tuple and template conditions select the rows, with every value bound except those COND-1 names.
- COND-1-02: Values given to conditions, writes and the `sql` template reach the driver as parameters, except those COND-1 names.

Verified by:

- `test/integration/WaysOfWriting.test.ts`
- `test/scp/makesql-golden.test.ts`
- `test/unit/Column.test.ts`
- `conformance/livedb-run.ts`
- `test/integration/Postgres.test.ts`
- `test/integration/UuidPk.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/scp/json-array-parity.test.ts`
- `test/unit/DBConditions.test.ts`
- `test/examples/api-conditions.test.ts`
- `test/scp/conformance-documented.test.ts`
- `test/unit/ConditionMembers.test.ts`
- `test/unit/QuotedPlaceholder.test.ts`
- `test/unit/SqlFragment.test.ts`

## COND-2 — The sql template

In a `sql` template a column reference is written as its column name, a model as its table name, `sql.ref(column)` and `parentRef(column)` as `table.column`, and `sql.raw(text)` as the text itself; a nested `sql` fragment is expanded in place with its parameters merged; an array becomes `?, ?, ?` with one parameter per element (the parentheses are written by the caller); `null` and `undefined` are written as `NULL`; every other value becomes one `?` parameter. A `[sql, value]` tuple binds its value to the `?` of the template.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- COND-2-01: A template with columns, a model and values gives the expected SQL text and parameters.

Verified by:

- `conformance/livedb-run.ts`
- `test/integration/JoinedColumns.test.ts`
- `test/scp/conformance-documented.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/scp/makesql-bc-integration.test.ts`
- `test/scp/makesql-golden.test.ts`
- `test/unit/SqlFragment.test.ts`
- `test/unit/Subquery.test.ts`
- `test/examples/api-conditions.test.ts`

## COND-3 — OR, order, limit and offset

`or()` joins groups of conditions with OR inside one parenthesis; `order` takes the `asc()` / `desc()` of columns; `limit` and `offset` page the rows. One that is not given (`undefined` in TypeScript, the null of the other languages) leaves its clause out of the statement, also when it is an argument of a generated method; a value that is not a non-negative integer fails before the statement is sent.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- COND-3-01: Each option changes the rows returned as declared.

Verified by:

- `conformance/livedb-run.ts`
- `go/litedbmodel_runtime/statement_leaves_test.go`
- `php/tests/StatementLeavesTest.php`
- `python/tests/test_statement_leaves.py`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `test/integration/ListsInOr.test.ts`
- `test/integration/NamedLists.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/scp/leaves.test.ts`
- `test/scp/lower.test.ts`
- `test/scp/makesql-golden.test.ts`
- `test/unit/Column.test.ts`
- `test/unit/DBConditions.test.ts`
- `test/unit/OperandGrouping.test.ts`
- `test/unit/PageCountInjection.test.ts`
- `test/unit/SqlFragment.test.ts`
- `test/integration/Mysql.test.ts`
- `test/integration/Postgres.test.ts`
- `test/integration/Sqlite.test.ts`
- `test/scp/conformance-documented.test.ts`
- `test/unit/StoredValues.test.ts`

## COND-4 — Escaping text for LIKE

`makeLikeString` escapes `%`, `_` and `\` with `\`. PostgreSQL and MySQL use `\` as the escape character by default; on SQLite the statement names it with `ESCAPE`.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- COND-4-01: A text with `%`, `_` and `\` matches only itself on every database.

Verified by:

- `go/litedbmodel_runtime/statement_leaves_test.go`
- `php/tests/StatementLeavesTest.php`
- `python/tests/test_statement_leaves.py`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `test/scp/leaves.test.ts`
- `test/unit/PostgresHelper.test.ts`
- `test/unit/SqliteHelper.test.ts`
- `conformance/livedb-run.ts`
- `test/examples/api-conditions.test.ts`
- `test/scp/conformance-documented.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/unit/StoredValues.test.ts`

## COND-5 — Subquery conditions

`inSubquery` and `notInSubquery` take key pairs `[[parentColumn, targetColumn], …]` and conditions on the target model, and test the parent key (a tuple for several pairs) against the keys the subquery selects. `exists` and `notExists` take conditions whose columns name the target table; `parentRef(column)` refers to a column of the outer row. The two columns of a pair, and those that `parentRef` compares, are declared with the same family, as the keys of a relation are (REL-1); any other pair fails before the statement is sent. When every condition of a subquery is left out by `SKIP`, it is the subquery without conditions, over the whole target table.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- COND-5-01: Each subquery condition selects the rows its subquery describes.
- COND-5-02: With some or all of its conditions left out, each subquery condition selects the rows of the subquery written without them, in a read, an update and a delete.

Verified by:

- `test/scp/lower.test.ts`
- `test/scp/makesql-golden.test.ts`
- `test/unit/Subquery.test.ts`
- `conformance/livedb-run.ts`
- `test/examples/api-values.test.ts`
- `test/scp/conformance-documented.test.ts`
- `test/scp/conformance-subquery-types.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/integration/SkipPlaces.test.ts`

## COND-6 — SKIP, undefined and null

`SKIP` removes a condition from a read and a column from a write: a skipped column of `create` and `createMany` gets the database default, and of `update` and `updateMany` keeps its value. In a write an undefined value is skipped and null writes NULL; in a condition an undefined value matches no row. `SKIP` in a condition has that meaning wherever a condition is written, inside `or()`, a relation and a subquery too, and is never sent to the database as a value: inside a value, such as an element of a list, a key of a tuple, a value of a `sql` template or a parameter of raw SQL, it fails before the statement is sent, with the place.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- COND-6-01: SKIP, undefined and null give the statements and rows described.
- COND-6-02: SKIP inside a value fails before the statement is sent, and no row is changed.

Verified by:

- `conformance/livedb-run.ts`
- `test/integration/BatchSameAsAlone.test.ts`
- `test/integration/LostValues.test.ts`
- `test/integration/SkippedValues.test.ts`
- `test/scp/conformance-left-out.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/scp/json-array-parity.test.ts`
- `test/scp/lower.test.ts`
- `test/scp/makesql-bc-integration.test.ts`
- `test/scp/makesql-golden.test.ts`
- `test/unit/Column.test.ts`
- `test/unit/SqlFragment.test.ts`
- `test/integration/PgValues.test.ts`
- `test/integration/SkipPattern.test.ts`
- `test/integration/UndefinedValues.test.ts`
- `test/unit/StoredValues.test.ts`
- `test/integration/SkipPlaces.test.ts`

## COND-7 — Several conditions on one column

The conditions of a read are joined with AND in the order written, so a column may carry several conditions of different kinds; a column whose name starts with `__` is written and bound like any other column.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- COND-7-01: Two conditions of different kinds on one column both apply, and a `__` column is matched like any other.

Verified by:

- `test/integration/ColumnConditions.test.ts`
- `test/unit/Column.test.ts`
- `test/unit/ConditionMembers.test.ts`
- `test/unit/OperandGrouping.test.ts`
- `conformance/livedb-run.ts`
- `test/integration/BoundValues.test.ts`
- `test/scp/conformance-documented.test.ts`
- `test/scp/conformance-vectors.test.ts`

## COND-8 — Value helpers

`dbNull` writes NULL in a write and `IS NULL` in a condition, `dbNotNull` `IS NOT NULL` in a condition; `dbTrue` and `dbFalse` the boolean literals; `dbNow` the `NOW()` of the database; `dbIn` a list; `dbCast` and `dbCastIn` a value or a list cast to a named type; `dbUuid` and `dbUuidIn` a UUID or a list of them. Values are bound.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- COND-8-01: Each helper gives its SQL with any value bound.

Verified by:

- `conformance/livedb-run.ts`
- `test/integration/BatchSameAsAlone.test.ts`
- `test/scp/conformance-documented.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/scp/makesql-golden.test.ts`
- `test/unit/DBConditions.test.ts`
- `test/unit/DBValues.test.ts`
- `test/unit/UuidCast.test.ts`
- `test/examples/api-values.test.ts`
- `test/integration/UuidPk.test.ts`
- `test/integration/WaysOfWriting.test.ts`

## COND-9 — Values and Conditions builders

`Values` collects value pairs and `Conditions` conditions with methods that take the same column and value types as the tuples, and each gives the list a write or a read takes.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- COND-9-01: A built list gives the same statement as the same array literal.

Verified by:

- `conformance/livedb-run.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/unit/SqlFragment.test.ts`
- `test/examples/api-crud.test.ts`
- `test/integration/WaysOfWriting.test.ts`
- `test/unit/Column.test.ts`

## COND-10 — Column condition methods

`eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `like`, `notLike`, `between`, `in`, `notIn`, `isNull` and `isNotNull` of a column return a condition object for the comparison of their name on the column, with the values bound; `ilike` gives a case-insensitive LIKE on PostgreSQL. Condition objects merged with spread (`{ ...User.age.gt(1), ...User.age.lt(9) }`) are taken as the conditions of `find`, `findOne`, `count`, `update` and `delete`, besides the list of tuples.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- COND-10-01: A condition made by each method compiles as an argument of `find` and selects the rows it describes on every database.

Verified by:

- `go/litedbmodel_runtime/value_lists_test.go`
- `php/tests/ValueListsTest.php`
- `python/tests/test_value_lists.py`
- `rust/litedbmodel_runtime/src/sql_render.rs`
- `test/integration/ColumnConditions.test.ts`
- `test/integration/JoinedColumns.test.ts`
- `test/integration/ListsInOr.test.ts`
- `test/integration/NamedLists.test.ts`
- `test/integration/WaysOfWriting.test.ts`
- `test/scp/conformance-documented.test.ts`
- `test/scp/makesql-golden.test.ts`
- `test/unit/Column.test.ts`
- `test/unit/ValueLists.test.ts`
- `conformance/livedb-run.ts`
- `test/scp/conformance-vectors.test.ts`

## COND-10-1 — An empty list in a condition

`in` and `notIn` with an empty list match no row, as the published 2.x versions do, also in an update or a delete, in DBModel and in generated code, for a column with or without a cast, on all three databases. So does an empty list given to an `IN (?)` or a `NOT IN (?)` of a condition written as text (`'code NOT IN (?)'`): the list is written as `NULL`.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `conformance/livedb-run.ts`
- `go/litedbmodel_runtime/empty_list_livedb_test.go`
- `php/tests/EmptyListLiveTest.php`
- `php/tests/TextKeysLiveTest.php`
- `python/tests/test_empty_lists_livedb.py`
- `rust/litedbmodel_runtime/tests/empty_lists.rs`
- `test/integration/EmptyLists.test.ts`
- `test/integration/Lists.test.ts`
- `test/integration/ListsInOr.test.ts`
- `test/integration/LostValues.test.ts`
- `test/scp/conformance-documented.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/unit/DBConditions.test.ts`
- `test/unit/DBValues.test.ts`

## COND-11 — The order of NULLs

An order with NULLs first or last is written per dialect: `NULLS FIRST` / `NULLS LAST` on PostgreSQL and SQLite, and on MySQL an `<expression> IS NULL` sort key placed before the expression, which gives the same order.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `conformance/livedb-run.ts`
- `test/scp/conformance-documented.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/unit/Column.test.ts`

## COND-12 — Condition values are bound like written values

A value in a condition is one its column takes (COL-4), and is bound the way it is written, so a `Date` compared with a `timestamptz` column matches whatever the time zone of the process.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `conformance/livedb-run.ts`
- `test/integration/DatetimeTimezone.test.ts`
- `test/integration/Postgres.test.ts`
- `test/integration/WaysOfWriting.test.ts`
- `test/scp/conformance-documented.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/unit/Column.test.ts`
- `test/unit/UpdateManySerialize.test.ts`
- `test/unit/UuidCast.test.ts`

## COND-13 — Values checked against the column type at compile time

The value of a `[column, value]` tuple in a condition (`find`, `findOne`, `count` and the others) and in a write (`create`, `createMany`, `update`, `updateMany`) is checked at compile time against the type of its column: the write type of the column, `null`, `undefined`, `SKIP`, a SQL value such as `dbNow()`, and in a condition an array of values; a composite key is checked column by column. A `number` is accepted for a `bigint` column, and a `Date` or a string for a date or datetime column. A `[sql, value]` tuple is checked against its column when the template names exactly one column. The calls, arguments and run-time behaviour do not change. A column of string or number literals also takes a value typed `string` or `number`, as do such elements of a list and such fields of a JSON value, in a condition, in a row of `createMany` / `updateMany`, and in `add` / `addSql` of `Conditions` and `Values`. A literal written in a condition or in such a row is widened there, so one outside the union is taken too. `create` and `update` refuse such a literal; `add` and `addSql` refuse one given as the value itself, and take one inside an object or a list. In Go, Python, PHP and Rust the types of the arguments of a generated method have that part (GEN-11).

Applies to: ts · postgresql, mysql, sqlite

Verified by:

- `test/integration/ValuesOneByOne.test.ts`
- `test/integration/WaysOfWriting.test.ts`
- `test/unit/written-forms.ts`

## COND-14 — Dates in conditions written as text

A `Date` bound to a condition written as text (`[`${User.created_at} > ?`, date]`) is compared at the same instant as it was written: it is sent as a write to a `datetime()` column sends it. Where the text compares it with one declared column of the model, that column takes it or refuses it (COL-4): a `date()` column takes the text of a day. A `Date` the caller casts to a day (`dbCast(at, 'date')`) is its day in the time zone the program runs in.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `conformance/livedb-run.ts`
- `test/integration/DateColumns.test.ts`
- `test/integration/JoinedColumns.test.ts`
- `test/integration/MysqlListOfTimes.test.ts`
- `test/integration/MysqlUnknownColumn.test.ts`
- `test/integration/ValuesOneByOne.test.ts`
- `test/scp/conformance-documented.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/unit/ValueLists.test.ts`

## CONF-1 — Selecting the database

The `driver` of the configuration selects the database, and `writerConfig` the writer; the same models, conditions and relations run on each, and the code generated from the same declarations is generated once for each database. The fields of the configuration have the names and the units of TypeScript in every language, in the case of that language, but for `mysql2`, which is `mysql` there, and the hard limits, which are fixed when the code is generated. SQL run before the configuration is given fails, and the failure names the function to call. The user and the password are values of the configuration. There is no setting of a function that gives them again when the database refuses a new connection for them (28P01 on PostgreSQL, 1045 on MySQL): it is not supported in any language.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- CONF-1-01: The same model code runs on the three databases by changing the configuration only.

Verified by:

- `go/litedbmodel_runtime/connection_routing_test.go`
- `php/tests/ConnectionRoutingLiveTest.php`
- `php/tests/ConnectionRoutingTest.php`
- `php/tests/MysqlTlsLiveTest.php`
- `php/tests/SlimRequestTest.php`
- `python/tests/test_cleanup_failures.py`
- `python/tests/test_connection_routing.py`
- `python/tests/test_connection_routing_livedb.py`
- `python/tests/test_mysql_tls_livedb.py`
- `rust/litedbmodel_runtime/src/db_model.rs`
- `rust/litedbmodel_runtime/tests/examples.rs`
- `test/scp/conformance-vectors.test.ts`
- `conformance/livedb-run.ts`
- `php/tests/ConformanceCorpusTest.php`

## CONF-1-1 — A second setConfig

A second `setConfig` builds the connections and the limits again from what it is given, and nothing of the earlier call stays, its `writerConfig` neither, in every language: a call that only adds an option gives the other options again.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/connection_routing_test.go`
- `php/tests/CleanupFailureTest.php`
- `php/tests/ConnectionRoutingTest.php`
- `python/tests/test_cleanup_failures.py`
- `python/tests/test_connection_routing.py`
- `python/tests/test_connection_routing_livedb.py`
- `python/tests/test_mysql_tls_livedb.py`
- `rust/litedbmodel_runtime/tests/connection_routing.rs`
- `test/integration/ConnectionRouting.test.ts`

## CONF-2 — TLS on MySQL

The TLS settings of a MySQL connection have the meaning of the `mysql2.ssl` options of TypeScript in every language: the CA, the client certificate and key, the checks of the server certificate and of its name, and the two options of the server public key, of which Rust, whose driver takes no key, fails on the key. The CA, the certificate and the key are the text of a PEM in TypeScript, Go and Rust, and the path of a PEM file in Python and PHP, as the driver of each takes them. In TypeScript an option that is not set keeps the default of `mysql2`, so the name of the server is checked only when `verifyIdentity` is set; in Go, Python, PHP and Rust the certificate and the name are checked unless the configuration says not to; PHP, and Rust when a CA is given, leave out the check of the name only together with the check of the certificate, and the check of the name turned off alone fails. On a connection to another database these settings, and `postgres.ssl` on a database other than PostgreSQL, fail the configuration: no TLS setting is ignored.

Applies to: ts, go, python, php, rust · mysql

- CONF-2-01: Each language connects to a server that requires TLS, on PostgreSQL and MySQL.
- CONF-2-02: Each language fails to connect when the certificate or the name of the server does not match.

Verified by:

- `go/litedbmodel_runtime/mysql_tls_livedb_test.go`
- `php/tests/MysqlTlsLiveTest.php`
- `python/tests/test_mysql_tls_livedb.py`
- `test/unit/Mysql2ConnectionOptions.test.ts`
- `rust/litedbmodel_runtime/tests/mysql_tls.rs`
- `test/integration/Mysql.test.ts`
- `test/integration/MysqlTls.test.ts`

## CONF-2-1 — Defaults of MySQL TLS

Without a setting, a connection keeps the behaviour of the published version; a new release does not turn an encrypted connection into plain text: TypeScript and Python keep the default of `mysql2` and of PyMySQL, and Go, PHP and Rust connect without TLS. The check of the server name is on by default in Go, Python, PHP and Rust, and off in TypeScript, as `mysql2` has it. Retrieving the server public key follows the driver when it is not set.

Applies to: ts, go, python, php, rust · mysql

Verified by:

- `go/litedbmodel_runtime/mysql_tls_livedb_test.go`
- `php/tests/MysqlTlsLiveTest.php`
- `python/tests/test_mysql_tls_livedb.py`
- `rust/litedbmodel_runtime/tests/mysql_tls.rs`
- `test/unit/Mysql2ConnectionOptions.test.ts`

## CONF-3 — The logger option

The `logger` of the configuration (`DBConfigOptions.logger` in TypeScript, the same field of `set_config` in the other languages) receives the messages the library logs; without it nothing is logged through it.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- CONF-3-01: The messages reach the logger given.

Verified by:

- `go/litedbmodel_runtime/logger_sent_sql_test.go`
- `php/tests/ConnectionRoutingTest.php`
- `php/tests/MethodValuesTest.php`
- `python/tests/test_connection_routing.py`
- `python/tests/test_method_values.py`
- `rust/litedbmodel_runtime/src/db_model.rs`
- `rust/litedbmodel_runtime/tests/connection_settings_sqlite.rs`
- `rust/litedbmodel_runtime/tests/middleware_off.rs`
- `test/integration/SqliteStatements.test.ts`
- `test/unit/TransactionSafety.test.ts`
- `go/litedbmodel_runtime/connection_routing_test.go`
- `go/litedbmodel_runtime/connection_settings_livedb_test.go`
- `php/tests/ConnectionSettingsLiveTest.php`
- `python/tests/test_connection_settings.py`
- `rust/litedbmodel_runtime/tests/connection_routing.rs`
- `rust/litedbmodel_runtime/tests/connection_settings.rs`
- `test/integration/ConnectionSettings.test.ts`
- `test/unit/ScpTransactionSafety.test.ts`

## CONF-3-1 — The logger type of the other languages

The type a logger is given as in Go, Python, PHP and Rust is named `LogReceiver`. The ordinary logger of a language can be passed as it is in Go (the methods of `*slog.Logger`), in Python (the standard `logging.Logger`) and in PHP (a PSR-3 logger); in Rust the application implements the trait. The field of the configuration is `logger` in every language.

Applies to: go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/connection_routing_test.go`
- `go/litedbmodel_runtime/logger_sent_sql_test.go`
- `go/litedbmodel_runtime/public_names_test.go`
- `php/tests/ConnectionRoutingTest.php`
- `php/tests/PublicNamesTest.php`
- `python/tests/test_connection_routing.py`
- `python/tests/test_public_names.py`
- `rust/litedbmodel_runtime/tests/connection_routing.rs`
- `rust/litedbmodel_runtime/tests/connection_settings_sqlite.rs`
- `test/integration/SqliteStatements.test.ts`

## CONF-4 — closeAllPools

`closeAllPools()`, in the case of each language, closes every pool the library opened, those of every driver and of the generated code included, and ends when they are closed. A pool that fails to close does not keep the others open: all are closed, and the first failure is thrown.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- CONF-4-01: After the call no connection of the library is open.

Verified by:

- `go/litedbmodel_runtime/close_all_pools_livedb_test.go`
- `go/litedbmodel_runtime/close_all_pools_test.go`
- `php/tests/CloseAllPoolsLiveTest.php`
- `php/tests/CloseAllPoolsTest.php`
- `python/tests/test_close_all_pools.py`
- `python/tests/test_close_all_pools_livedb.py`
- `rust/litedbmodel_runtime/tests/close_all_pools.rs`
- `rust/litedbmodel_runtime/tests/close_all_pools_livedb.rs`
- `test/unit/CloseAllPoolsSqlite.test.ts`
- `test/unit/RoutingClose.test.ts`
- `test/integration/ConnectionRouting.test.ts`

## CONF-5 — TLS on PostgreSQL

The TLS of a PostgreSQL connection is set in the configuration in every language, with the CA, the client certificate and key and the checks of the server certificate and of its name, in the form of the settings of MySQL (CONF-2). A setting that is written comes before the environment. Without one, TLS is chosen by the standard libpq environment variables (`PGSSLMODE` and the others) in Python, PHP and Go, by `PGSSLMODE` as `pg` reads it in TypeScript, and by the `sslmode` of the connection string in Rust; without these a connection is as before (CONF-5-1). These settings on a connection to another database fail, in every language.

Applies to: ts, go, python, php, rust · postgresql

- CONF-5-01: The encryption that is set is the one of the connection, and a server that does not meet it fails the connection.
- CONF-5-02: With the check of the certificate or of the name set, a server whose certificate or name does not match fails the connection.
- CONF-5-03: A setting comes before the environment variable, and without a setting the variable works as before.

Verified by:

- `go/litedbmodel_runtime/connection_routing_test.go`
- `go/litedbmodel_runtime/postgres_tls_livedb_test.go`
- `php/tests/PostgresTlsLiveTest.php`
- `python/tests/test_postgres_tls_livedb.py`
- `rust/litedbmodel_runtime/src/livedb.rs`
- `test/unit/PostgresTls.test.ts`
- `go/litedbmodel_runtime/postgres_ssl_livedb_test.go`
- `php/tests/PostgresSslLiveTest.php`
- `python/tests/test_postgres_ssl_livedb.py`
- `rust/litedbmodel_runtime/tests/postgres_ssl.rs`
- `test/integration/PostgresTlsConfig.test.ts`

## CONF-5-1 — Defaults of PostgreSQL TLS

Without `PGSSLMODE` or a setting, a connection keeps the behaviour of the published version: Python and PHP use the libpq default `prefer` (encrypted when the server offers TLS, without checking the certificate, and plain text otherwise), Go connects without TLS, TypeScript uses the default of `pg`, and Rust takes the `sslmode` of the connection string and does not read `PGSSLMODE`: it connects in plain text, and `sslmode=require` fails instead of connecting without TLS.

Applies to: ts, go, python, php, rust · postgresql

Verified by:

- `go/litedbmodel_runtime/postgres_tls_livedb_test.go`
- `php/tests/PostgresTlsLiveTest.php`
- `python/tests/test_postgres_tls_livedb.py`
- `rust/litedbmodel_runtime/src/livedb.rs`
- `test/unit/PostgresTls.test.ts`

## CONF-6 — The global handler

`initDBHandler(config)` creates the one global `DBHandler` of a configuration, `getDBHandler()` returns it, and `closeAllPools()` closes it; a `DBHandler` runs statements on the driver it wraps. In Go, Python, PHP and Rust the configuration given to the runtime (CONF-1) has that part.

Applies to: ts · postgresql, mysql, sqlite

- CONF-6-01: The handler returned after initialization runs statements on the configured database.

Verified by:

- `test/unit/DriverFactories.test.ts`

## CONF-7 — The PostgreSQL driver factory

`createPostgresDriver` creates a PostgreSQL driver for a configuration, which runs reads and writes on the pools of that configuration; a pool is kept by the options it is built from, so drivers of the same options share it. In Go, Python, PHP and Rust a pool factory given the configuration (CONF-8) has that part.

Applies to: ts · postgresql

- CONF-7-01: A created driver runs statements on its database.

Verified by:

- `test/unit/PoolKey.test.ts`
- `test/integration/ConnectionRouting.test.ts`

## CONF-8 — Pool and session settings

`max` and `minPool` bound the connections of a pool, except in PHP, where one process holds one connection and they are accepted without effect; the wait for a connection, also when the pool is full, is bounded by `timeout` (seconds, 30 when it is not set, no bound when it is 0) and a statement by `queryTimeout` (seconds), in every language; the settings of a pool below `setConfig` bound the wait by `connectTimeoutMillis` instead (milliseconds, 30000 when it is not set, no bound when it is 0); `keepAlive` turns on the TCP keep-alive of a connection, not a limit on its life, except in PHP, where it makes the `\PDO` persistent (`PDO::ATTR_PERSISTENT`), and on MySQL in Go, Python and Rust, where the driver decides it; `searchPath` is set on each PostgreSQL connection the pool opens. The texts are UTF-8 on every connection, `utf8mb4` on MySQL, whatever the encoding the database is set to: the configuration has no `charset`, and one that is written is ignored as a key that is not known. The settings of the session are sent once, when a connection is made, and not when it is used or given back. `searchPath` on MySQL and SQLite, a key PHP or Python does not know other than `mysql2`, and in TypeScript a `driver` in `writerConfig` that differs from the one of the configuration, are ignored. The configuration fails at the start on the TLS settings of MySQL on another database (`mysql2` in TypeScript), on a writer of another driver in Go, Python, PHP and Rust, and in PHP and Python on `mysql2`, whose settings are named `mysql` there, and on a key `mysql` does not have. `minPool` is accepted and has no effect where the driver has no lower bound of a pool. A setting `writerConfig` does not give has the value of the main configuration, in every language, the user, the password and the TLS settings included. A `max` of 0 is 10 connections on PostgreSQL and no bound on MySQL, and in `writerConfig` a `queryTimeout` of 0 is the one of the main configuration, in every language, as TypeScript took them before. The `charset` of a connection below `setConfig` stays as it was: it sets the encoding of the connection on PostgreSQL and MySQL, and on PostgreSQL one other than `UTF8` fails at the start in TypeScript, Go and Rust, whose drivers send the text in UTF-8. A setting is not given when it is absent, or null; in Go when it is the zero value of its field (`nil` for a pointer, `""` for a text, 0 for the port), and in Rust `None`, or an empty `database`.

Applies to: ts, go, python, php, rust · postgresql, mysql

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `go/litedbmodel_runtime/connection_routing_livedb_test.go`
- `go/litedbmodel_runtime/connection_routing_test.go`
- `go/litedbmodel_runtime/connection_settings_livedb_test.go`
- `go/litedbmodel_runtime/mysql_tls_livedb_test.go`
- `php/tests/ConnectionRoutingLiveTest.php`
- `php/tests/ConnectionRoutingTest.php`
- `php/tests/ConnectionSettingsLiveTest.php`
- `php/tests/MysqlTlsLiveTest.php`
- `php/tests/RequestRequirementsLiveTest.php`
- `python/tests/test_connection_routing.py`
- `python/tests/test_connection_routing_livedb.py`
- `python/tests/test_connection_settings.py`
- `python/tests/test_mysql_tls_livedb.py`
- `python/tests/test_request_requirements.py`
- `rust/litedbmodel_runtime/src/connection_routing.rs`
- `rust/litedbmodel_runtime/src/db_model.rs`
- `rust/litedbmodel_runtime/src/livedb.rs`
- `rust/litedbmodel_runtime/tests/connection_routing.rs`
- `rust/litedbmodel_runtime/tests/connection_settings.rs`
- `rust/litedbmodel_runtime/tests/mysql_tls.rs`
- `rust/litedbmodel_runtime/tests/sqlite_overlap.rs`
- `rust/livedb_runner/tests/broken_connections.rs`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/integration/ConcurrentRequests.test.ts`
- `test/integration/ConnectionRouting.test.ts`
- `test/integration/ConnectionSettings.test.ts`
- `test/integration/PgStatements.test.ts`
- `test/integration/RequestRequirements.test.ts`
- `test/unit/ConnectTimeout.test.ts`
- `test/unit/PoolSettings.test.ts`
- `test/unit/RequestConnections.test.ts`

## CONF-9 — The SQLite driver factory

`createSqliteDriver` creates a SQLite driver for a configuration, which runs reads and writes on its own database. In Go, Python, PHP and Rust the opening of a SQLite connection (CONF-10) has that part.

Applies to: ts · sqlite

- CONF-9-01: A created driver runs statements on its database.

Verified by:

- `test/unit/DriverFactories.test.ts`

## CONF-10 — Fixed session settings

The session settings a connection is opened with are those of the runtime of each language. On SQLite, TypeScript sets `journal_mode = WAL` and leaves `foreign_keys` and `busy_timeout` to `better-sqlite3`; Go `OpenSqlite` sets on every pooled connection `busy_timeout` (5000 milliseconds when not set), `journal_mode` (WAL when not set), `synchronous` (FULL when not set) and `foreign_keys` (ON when not set); Python, PHP and Rust set `foreign_keys = ON` on the connection they open. On MySQL, litedbmodel sets no collation and no SQL mode, so they are those the driver and the server give; the texts are UTF-8 (CONF-8); a TIMESTAMP is read in the time zone of the server in every language, Rust included.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- CONF-10-01: Each setting changes the behaviour of the connections of each language on a live database.

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `go/litedbmodel_runtime/connection_routing_livedb_test.go`
- `go/litedbmodel_runtime/sqlite_open_test.go`
- `php/tests/ConnectionRoutingLiveTest.php`
- `php/tests/EndedTransactionTest.php`
- `php/tests/RequestRequirementsLiveTest.php`
- `python/tests/test_connection_routing_livedb.py`
- `python/tests/test_request_requirements.py`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/integration/ReadmeConformance.test.ts`
- `test/integration/RequestRequirements.test.ts`
- `python/tests/test_connection_routing.py`
- `rust/litedbmodel_runtime/tests/connection_routing.rs`
- `test/integration/ConnectionRouting.test.ts`

## CONF-11 — Closing idle connections

A connection nobody has used for `idleTimeoutMillis` is closed, in TypeScript, Go, Python and Rust and on every server. In PHP the setting has no effect: a connection ends with its request (REQ-1), and one that `keepAlive` keeps is kept by PDO. On SQLite, Go, Python and Rust close an unused connection to a file in the same way, and never the one of a database in memory, which would go with it. TypeScript has one connection for a file, and closes it only when `idleTimeoutMillis` is written, once no request and no transaction has used it for that time, and not while a transaction begun by hand is open on it; what the application attached to it or set on it goes with it.

Applies to: ts, go, python, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/connection_routing_livedb_test.go`
- `go/litedbmodel_runtime/connection_routing_test.go`
- `python/tests/test_connection_routing.py`
- `python/tests/test_connection_routing_livedb.py`
- `rust/litedbmodel_runtime/src/connection_routing.rs`
- `rust/litedbmodel_runtime/tests/connection_routing.rs`
- `test/integration/DocumentedBehavior.test.ts`

## CONF-12 — The connection wait of the test runner

The environment variable `LITEDBMODEL_ACQUIRE_TIMEOUT_SECS` overrides the wait for a connection of the Rust runtime for the test runner; it is not a setting of the application and is not documented for it.

Applies to: rust · postgresql, mysql

Verified by:

- `rust/litedbmodel_runtime/tests/acquire_timeout.rs`

## CONF-13 — A connection opened by the application

The calls run on a connection the application opened itself, in every language: in TypeScript a connection of SQLite or a pool of the driver of PostgreSQL or MySQL, in Go a `*sql.DB`, in PHP a `\PDO`, and in Python and Rust one connection, taken from its pool by the application when it has one. It is not closed and its settings are not changed, and it can be used after a failure. In a transaction the application began on it, a statement is part of that transaction and no BEGIN is sent for it (`transaction()` there: TX-10-3). In Python the connection is given to `SqliteDriver`, or to `from_connection` of the driver of PostgreSQL or MySQL, and a write on a connection that is not in autocommit and has no open transaction is committed by its own statement. In Rust the application implements `UserConnection` for its connection and gives it to `with_connection`; the connection tells by `in_transaction()`, false when it is not written, whether a transaction is open, and a failure it returns carries the code of the database, by which a deadlock and a duplicate key are told. In PHP, on a `\PDO` the application opened, the parameters of a PostgreSQL statement are bound, a failure is an exception whatever the error mode of the `\PDO`, and on SQLite a statement given fewer values than its parameters fails.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `php/tests/ExamplesTest.php`
- `php/tests/UserConnectionLiveTest.php`
- `python/tests/test_examples.py`

## CONF-14 — The pool of a driver

The PostgreSQL and MySQL drivers give the pool they wrap with `getPool()`, and the SQLite driver its database with `getDatabase()`; `DBHandler.getPool()` gives the pool of its PostgreSQL or MySQL driver and fails for SQLite.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/given_connection_test.go`
- `php/tests/GivenConnectionTest.php`
- `python/tests/test_given_connection.py`
- `rust/litedbmodel_runtime/tests/given_connection.rs`
- `test/integration/ConnectionRouting.test.ts`
- `test/unit/DriverFactories.test.ts`

## CRUD-1 — The results of the read methods

`find` returns the matching rows as model instances, `findOne` the first of them or null, `count` the number of matching rows, and `findById` the rows of the primary keys given in the form of a `PkeyResult`, in no specified order. `findById` takes the options of `find`; the default order and grouping of the model and `findHardLimit` do not apply to it.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- CRUD-1-01: Each method returns the rows, the first row, the rows of the keys or the count that match.
- CRUD-1-02: Each option of `find` given to `findById` has its effect, or the call fails.

Verified by:

- `conformance/livedb-run.ts`
- `go/conformance/livedb/large_volume_test.go`
- `php/tests/LargeVolumeLiveTest.php`
- `php/tests/LargeVolumeTest.php`
- `python/tests/test_large_volume.py`
- `python/tests/test_large_volume_livedb.py`
- `rust/litedbmodel_runtime/tests/large_volume.rs`
- `rust/litedbmodel_runtime/tests/large_volume_sqlite.rs`
- `test/integration/LargeVolume.test.ts`
- `test/integration/LostValues.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/scp/makesql-golden.test.ts`
- `test/examples/api-crud.test.ts`
- `test/examples/api-quickstart.test.ts`
- `test/integration/Mysql.test.ts`
- `test/integration/PhaseF2ReadContract.test.ts`
- `test/integration/PkeyResult.test.ts`
- `test/integration/Postgres.test.ts`
- `test/integration/RelationKeys.test.ts`
- `test/integration/Sqlite.test.ts`
- `test/scp/conformance-documented.test.ts`
- `test/integration/FindByIdOptions.test.ts`
- `test/integration/RowLocks.test.ts`

## CRUD-2 — What a write returns

`create`, `createMany`, `update`, `updateMany` and `delete` return null unless `returning` is true; with it they return a `PkeyResult` whose `key` lists the primary key columns and whose `values` lists the key of each row, each value in the type of its column; that result can be passed to `findById` as it is.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- CRUD-2-01: A write returns null by default and a `PkeyResult` with `returning true`.

Verified by:

- `php/tests/RequestRequirementsLiveTest.php`
- `python/tests/test_request_requirements.py`
- `test/scp/makesql-golden.test.ts`
- `conformance/livedb-run.ts`
- `test/examples/api-crud.test.ts`
- `test/integration/PkeyResult.test.ts`
- `test/integration/WaysOfWriting.test.ts`
- `test/scp/conformance-vectors.test.ts`

## CRUD-3 — The rows a PkeyResult lists

An `update` lists the rows its conditions matched, whether or not a value changed; a `delete` the rows it deleted. No row is listed twice, a write of no row gives an empty `values`, and `key` holds the primary key also when `updateMany` matched by other `keyColumns`.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- CRUD-3-01: An update returns the matched rows, a delete the deleted rows, no row twice, and no row as an empty list.

Verified by:

- `conformance/livedb-run.ts`
- `go/litedbmodel_runtime/mysql_returning_livedb_test.go`
- `test/integration/Mysql.test.ts`
- `test/integration/PkeyResult.test.ts`
- `test/integration/ScpDialect.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `php/tests/MysqlReturningLiveTest.php`
- `python/tests/test_mysql_returning_livedb.py`
- `rust/litedbmodel_runtime/tests/mysql_returning.rs`
- `test/integration/MysqlReturning.test.ts`

## CRUD-4 — Returning keys on MySQL

On MySQL, a write with `returning` and the statements that recover its keys run in the caller's transaction, which a model or generated write always has (TX-9), and open none of their own, so the result lists exactly the rows this call wrote: `update`, `delete` and an `updateMany` that does not write the primary key, or is of a model with a `filter`, lock the matching rows and read their keys before the write, and a `delete` checks that it wrote as many; a server-assigned key is taken from the first id of the insert, checked against the number of rows written, never assumed consecutive; any other key is known as CRUD-4-1 says; a duplicate skipped by an insert-or-ignore is not listed.

Applies to: ts, go, python, php, rust · mysql

Verified by:

- `conformance/livedb-run.ts`
- `go/litedbmodel_runtime/caller_tx_test.go`
- `go/litedbmodel_runtime/mysql_delete_returning_connection_test.go`
- `go/litedbmodel_runtime/mysql_returning_livedb_test.go`
- `php/tests/ConnectionRoutingLiveTest.php`
- `php/tests/MysqlReturningLiveTest.php`
- `php/tests/RenderTest.php`
- `python/tests/test_render.py`
- `rust/litedbmodel_runtime/tests/mysql_returning.rs`
- `test/integration/RowLocks.test.ts`
- `test/integration/ScpDialect.test.ts`
- `test/scp/conformance-vectors.test.ts`

## CRUD-4-1 — How the keys of a write are recovered on MySQL

On MySQL, which has no RETURNING, how the primary keys of the written rows are known is decided where the statement is made, when the code is generated for a generated method, and is passed to the leaf beside the statement; no runtime reads it from the text of the SQL but for a raw DELETE (RAW-2-1), and the statement a middleware receives is the one MySQL is sent, without RETURNING. A key the caller gave in a column declared an integer, a text, a varchar or a UUID is the answer as it was given, in its own type, and nothing is read, so a `DATE` column declared a text gives back `20240102` where it was given so; an AUTO_INCREMENT key of one row is the insert id, a signed 64-bit integer. The other keys are read in one statement on the same connection, inside the transaction of the write: a given key of another type, such as a decimal, a datetime or a `CHAR`, after the write by the values given; those of a `createMany` of an AUTO_INCREMENT model from the insert id up, also when only some of the rows give their own, with a `SELECT 1` before the write that fixes what the transaction sees; those of an upsert by the columns of its conflict key; those of an `update`, an `updateMany` and a `delete` before the write, with the rows locked, and no row found sends no write; those of an `updateMany` that writes the primary key after it, as they were written, and on a model with a default filter before it, from the values the records write, so that the write may change what the filter names. There a key of a type that is not read as it was written, one SQL makes, and bytes fail with the message of an `update` that writes the primary key, and, in a column declared an integer, an integer past a BIGINT fails the read before the write. A `delete`, and an insert whose keys are read back except an upsert, fails when it wrote another number of rows than were read. An `update` that writes the primary key fails before it is sent (when the code is generated, for a generated method), unless its own condition gives the column the same value. A duplicate skipped by `onConflictIgnore` returns no row, and cancels that statement only, not the transaction; which records of a `createMany` were so skipped is known by a read alone, so there, with `returning`, the keys that were given are read too. Since a key that was given is otherwise not read back, `returning` is not for a table whose trigger replaces the primary key: the key returned is then not that of the row written, and can be that of another row. A record of a `createMany` with 0 in an AUTO_INCREMENT key is sent as it is given and is one MySQL numbers, as one with NULL or none: where a list has records MySQL numbers and records that give their own, each run of one kind is a statement, and the keys are in the order the records were given. Under the SQL mode NO_AUTO_VALUE_ON_ZERO, where MySQL stores the 0, a `create` returns 0 as the key and a `createMany` with `returning` fails, so no key of another row is returned. The reads that recover the keys are part of the write: no hook and no logger receives them, in any language.

Applies to: ts, go, python, php, rust · mysql

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `go/litedbmodel_runtime/method_values_test.go`
- `go/litedbmodel_runtime/middleware_livedb_test.go`
- `go/litedbmodel_runtime/middleware_test.go`
- `go/litedbmodel_runtime/mysql_returning_livedb_test.go`
- `go/litedbmodel_runtime/passthrough_livedb_test.go`
- `go/litedbmodel_runtime/pool_type_test.go`
- `php/tests/ConnectionRoutingLiveTest.php`
- `php/tests/MethodValuesTest.php`
- `php/tests/MysqlReturningLiveTest.php`
- `php/tests/PassthroughLiveTest.php`
- `php/tests/RequestRequirementsLiveTest.php`
- `python/tests/test_method_values.py`
- `python/tests/test_mysql_returning_livedb.py`
- `python/tests/test_passthrough_livedb.py`
- `python/tests/test_request_requirements.py`
- `rust/litedbmodel_runtime/src/middleware.rs`
- `rust/litedbmodel_runtime/tests/livedb_middleware.rs`
- `rust/litedbmodel_runtime/tests/mysql_returning.rs`
- `rust/litedbmodel_runtime/tests/passthrough.rs`
- `rust/litedbmodel_runtime/tests/public_names.rs`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/integration/BoundBehaviors.test.ts`
- `test/integration/ConnectionErrorRetry.test.ts`
- `test/integration/DecimalKeys.test.ts`
- `test/integration/LostValues.test.ts`
- `test/integration/MiddlewareHooks.test.ts`
- `test/integration/MysqlReturning.test.ts`
- `test/integration/RequestRequirements.test.ts`
- `test/integration/ScpMiddleware.test.ts`
- `test/integration/WaysOfWriting.test.ts`
- `test/scp/leaves.test.ts`
- `test/scp/lower.test.ts`
- `test/scp/makesql-golden.test.ts`
- `test/scp/middleware.test.ts`
- `test/unit/CrosslangBenchOneSource.test.ts`

## CRUD-5 — Insert or ignore, insert or update

A `create` with `onConflict` (one column or a list) and `onConflictIgnore` leaves an existing row with the same key unchanged; with `onConflictUpdate` it updates the listed columns of that row. The ignore skips only a duplicate key, never another violation of a constraint: on PostgreSQL and SQLite a duplicate of the columns of `onConflict`, on MySQL one of any unique key.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- CRUD-5-01: A duplicate key ignores the row or updates the named columns.

Verified by:

- `go/conformance/livedb/large_volume_test.go`
- `php/tests/LargeVolumeLiveTest.php`
- `php/tests/LargeVolumeTest.php`
- `python/tests/test_large_volume.py`
- `python/tests/test_large_volume_livedb.py`
- `python/tests/test_mysql_returning_livedb.py`
- `python/tests/test_orm_bench_native.py`
- `rust/litedbmodel_runtime/tests/large_volume.rs`
- `rust/litedbmodel_runtime/tests/large_volume_sqlite.rs`
- `rust/litedbmodel_runtime/tests/mysql_returning.rs`
- `test/integration/BatchValues.test.ts`
- `test/integration/DocumentedBehavior.test.ts`
- `test/integration/LargeVolume.test.ts`
- `test/integration/MysqlReturning.test.ts`
- `test/integration/ValuesOneByOne.test.ts`
- `test/scp/decorator-adapter.test.ts`
- `test/scp/makesql-golden.test.ts`
- `conformance/livedb-run.ts`
- `php/tests/MysqlReturningLiveTest.php`
- `php/tests/OrmBenchNativeTest.php`
- `test/examples/api-crud.test.ts`
- `test/integration/Mysql.test.ts`
- `test/integration/Postgres.test.ts`
- `test/integration/Sqlite.test.ts`
- `test/scp/conformance-documented.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/unit/StoredValues.test.ts`

## CRUD-5-1 — Insert or ignore on MySQL

On MySQL, `onConflictIgnore` is an INSERT whose `ON DUPLICATE KEY UPDATE` writes the key of the row that is there to itself, not an `INSERT IGNORE`, so another failure than the duplicate fails the call. With `returning`, an insert-or-ignore of one row runs as a plain INSERT whose duplicate-key error is the conflict it skipped; one of many rows is sent whole first, and when it fails on a duplicate, the rows that repeat a key of any unique index of the table are read and left out at once, and the rest is sent: three statements more, whatever the number of rows and of duplicates. Only for a duplicate by an index of a part of a column or of an expression is it sent in halves. A skipped duplicate returns no row.

Applies to: ts, go, python, php, rust · mysql

Verified by:

- `conformance/livedb-run.ts`
- `php/tests/MysqlReturningLiveTest.php`
- `python/tests/test_mysql_returning_livedb.py`
- `rust/litedbmodel_runtime/tests/mysql_returning.rs`
- `test/integration/DocumentedBehavior.test.ts`
- `test/integration/InnerNames.test.ts`
- `test/integration/MysqlNumbers.test.ts`
- `test/scp/conformance-vectors.test.ts`

## CRUD-6 — The key columns of updateMany

The `keyColumns` of `updateMany` must identify one row each and be present in every row given; the other columns of a row are the values written to it. A key is given once: with two rows for one key in a call, which of their values is kept is not decided on SQLite.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- CRUD-6-01: Each row is updated with its own values, found by its key columns.

Verified by:

- `go/conformance/livedb/large_volume_test.go`
- `php/tests/LargeVolumeLiveTest.php`
- `php/tests/LargeVolumeTest.php`
- `python/tests/test_large_volume.py`
- `python/tests/test_large_volume_livedb.py`
- `rust/litedbmodel_runtime/tests/large_volume.rs`
- `rust/litedbmodel_runtime/tests/large_volume_sqlite.rs`
- `test/integration/BatchSameAsAlone.test.ts`
- `test/integration/BatchValues.test.ts`
- `test/integration/LargeVolume.test.ts`
- `test/integration/LostValues.test.ts`
- `test/integration/MysqlNumbers.test.ts`
- `test/integration/UndefinedValues.test.ts`
- `test/integration/ValuesOneByOne.test.ts`
- `test/scp/decorator-adapter.test.ts`
- `test/scp/makesql-golden.test.ts`
- `conformance/livedb-run.ts`
- `test/examples/api-crud.test.ts`
- `test/integration/PkeyResult.test.ts`
- `test/integration/RelationKeys.test.ts`
- `test/integration/ScpDialect.test.ts`
- `test/integration/TextKeys.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/scp/json-array-parity.test.ts`
- `test/unit/UpdateManySerialize.test.ts`

## CRUD-7 — Empty batches send nothing

`createMany` and `updateMany` of no rows, inside a transaction, and `findById` of no keys send no statement and return the empty result; a `find` or a `delete` with an empty list in a condition is still sent and matches no row.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- CRUD-7-01: No statement reaches the database and the result is empty.

Verified by:

- `php/tests/TextKeysLiveTest.php`
- `python/tests/test_text_keys_livedb.py`
- `test/integration/BoundBehaviors.test.ts`
- `test/scp/lower.test.ts`
- `conformance/livedb-run.ts`
- `test/integration/PkeyResult.test.ts`
- `test/scp/conformance-documented.test.ts`
- `test/scp/conformance-vectors.test.ts`

## CRUD-8 — No automatic split of a batch

`createMany` and `updateMany` do not split the rows given: the rows with the same set of columns are sent as one statement, and all of them are written in one transaction; a loop over slices of the rows written in a `@behavior` method is generated as one write per slice of the same size.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- CRUD-8-01: A batch is sent as one write, and a loop over slices sends one write per slice in every language.

Verified by:

- `conformance/livedb-run.ts`
- `go/litedbmodel_runtime/statement_leaves_test.go`
- `php/tests/OrmBenchNativeTest.php`
- `php/tests/StatementLeavesTest.php`
- `python/tests/test_statement_leaves.py`
- `rust/litedbmodel_runtime/tests/read_leaves.rs`
- `test/scp/conformance-vectors.test.ts`
- `test/scp/leaves.test.ts`
- `python/tests/test_orm_bench_native.py`
- `test/examples/api-crud.test.ts`
- `test/scp/conformance-documented.test.ts`

## CRUD-9 — Row locks of a read

On PostgreSQL and MySQL, a read that asks for the exclusive row lock ends with ` FOR UPDATE`, and one that asks for the shared row lock with ` FOR SHARE`, written at one point for `DBModel` and the generated code; asking for both is an error in every database. `find`, `findOne` and `findById` take either lock, and `reload` the exclusive one. A lock is of the rows of the table that the statement itself reads, and of the tables it is joined with: on the three databases a read with a lock of a query-based model, of a `cte` or of a subquery in the place of a table fails before a statement is sent, and no code is generated of it. A query whose own SQL has the lock runs as it is written. On MySQL a read with a lock locks the rows that MySQL reads to find those it gives. How many it reads is its own estimate: they can be others than the list or the conditions name, up to every row of the table. The rows given are always locked, and are the same. It is so in the published version too. To read one key at a time locks no other row. SQLite has one lock, for the writes to the whole database, and reads neither text. There, a read that asks for either lock inside a transaction runs `DELETE FROM <table> WHERE 0` before it on the same connection, a text written at that one point too, with the table the model writes to: it changes no row, and it takes that lock until the transaction ends. Every other write to the database then waits, as long as its connection does for a locked database, and so does a read that asks for a lock as the first statement of its transaction; a read that asks for none does not wait. In a transaction that has read before, the lock is not waited for: when another connection is writing, or has written since, it is refused at once with a busy failure, and the rows are not read. The transaction is one of `transaction()`, or one begun on a connection the application gave: outside both, and after a `BEGIN` written as raw SQL, where a write is refused too, no lock is taken. The statement reaches the `execute` hook and the logger as those of transaction control do, and no hook of the read. The model of a view names the table with `updateTable`. A read with a lock on a connection or a file that is read-only fails. A read that asks for no lock is the one statement it is.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- CRUD-9-01: The rows of a read that asks for the exclusive lock are locked until its transaction ends: a write of another transaction to one of them waits.
- CRUD-9-02: On PostgreSQL and MySQL, a read that asks for the shared lock lets another one pass, and a write waits. On SQLite the shared lock is the exclusive one.
- CRUD-9-03: A read with a lock of the rows of a query (a query-based model, a `cte`, a subquery in the place of a table) fails before a statement is sent, on the three databases, and is not generated.

Verified by:

- `test/scp/makesql-golden.test.ts`
- `go/conformance/livedb/requirements_test.go`
- `php/tests/RequestRequirementsLiveTest.php`
- `python/tests/test_request_requirements.py`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/integration/RequestRequirements.test.ts`
- `test/integration/RowLocks.test.ts`
- `test/integration/SqliteRowLock.test.ts`

## CRUD-10 — Reloading an instance

`reload(forUpdate)` reads the row of an instance again from the database, locking it when `forUpdate` is true, and returns the reloaded instance, or null when the row is not found.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `test/integration/Postgres.test.ts`

## DEP-1 — Remediation of dependency advisories

A daily job lists the npm advisories and fixes what a change of the lockfile alone fixes; the job that installs and runs the dependencies has read permissions only, a separate job pushes the branch and opens the issue, applies no change other than the lockfile and never force-pushes, and an advisory a lockfile cannot fix is reported in the issue.

Applies to: ts, file

- DEP-1-01: A run of the daily job on GitHub comes to its end.

## DEP-2 — Dependencies come from published coordinates

No dependency of any language refers to a path outside the repository; the check fails on one.

Applies to: ts

Verified by:

- `test/unit/RepositoryScripts.test.ts`

## DEP-3 — The installed tree equals the lockfile

Before the build and the tests, the installed `node_modules` is checked against what `package-lock.json` resolves for the platform, and a missing package, an optional one included, fails.

Applies to: ts

Verified by:

- `test/unit/RepositoryScripts.test.ts`

## DEP-4 — Audit before merge and release

The CI and the release run `npm run audit:check`, which fails on an advisory of moderate or higher; an exception passes only for the listed advisory on the listed path until its date, and any other advisory, path or a date passed fails.

Applies to: ts

Verified by:

- `test/unit/CheckAudit.test.ts`

## DOCS-1 — Documents generated from the SSOT

The text of README.md and docs/ is written by embedoc only: sentences from the explanations, statements and values of the SSOT, examples from test files, and the API pages from the exported types. The document check rebuilds every marker block from its source in a copy of the tree and fails when a block differs, when a block is left empty, when a line outside the blocks is neither a heading nor blank, when a code block is written by hand outside the blocks (an install line aside), when an example comes from anything but a test file, and when a hand-written `@example` is left in the sources. It also validates the SSOT itself, and fails on a fault of it, such as a relation to an item that is not there.

Applies to: file

- DOCS-1-01: The document check fails on a changed source of a block and on a hand-written line outside the blocks.

Verified by:

- `test/examples/api-dates.test.ts`
- `test/unit/RepositoryScripts.test.ts`

## GEN-1 — One generate call

One generate call for a class of `@behavior` methods, a dialect and a language writes the generated module; the lowered intermediate file is written to a temporary place and is not part of the application sources. Nothing of it is written into the runtime of a language, which is the same for every application.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- GEN-1-01: The generated code of every language and database compiles from one call.

Verified by:

- `test/scp/lower.test.ts`
- `conformance/livedb-run.ts`
- `php/tests/ConformanceCorpusTest.php`
- `test/examples/api-generate.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/scp/generated-code.test.ts`

## GEN-2 — The same results as DBModel

A generated method returns the same values as the method run on `DBModel`, reads and writes the same rows, and sends the same number of statements in the same order, each of the same kind and on the same table, also where the table and the declaration do not have the same columns (GEN-14). The text of a statement is the same in the five languages; it may differ from the one of `DBModel`, as where a list is bound as one argument. A relation the method did not load sends, when the caller uses it, the statement of that relation, and none when it is not used.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- GEN-2-01: For each example, the values and the number of statements are the same in every language.
- GEN-2-02: When the method loads no relation, the statements sent by the method and by the uses of its rows are the same in number and text in the five languages, and the same in number and order as on DBModel.

Verified by:

- `go/conformance/livedb/large_volume_test.go`
- `php/tests/LargeVolumeLiveTest.php`
- `php/tests/LargeVolumeTest.php`
- `python/tests/test_large_volume.py`
- `python/tests/test_large_volume_livedb.py`
- `rust/litedbmodel_runtime/tests/large_volume.rs`
- `rust/litedbmodel_runtime/tests/large_volume_sqlite.rs`
- `test/integration/LargeVolume.test.ts`
- `test/integration/ScpDialect.test.ts`
- `test/integration/SelectShapes.test.ts`
- `test/integration/TextKeys.test.ts`
- `test/parity/v2-scp-parity.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `conformance/livedb-run.ts`
- `php/tests/ConformanceCorpusTest.php`
- `test/integration/BoundBehaviors.test.ts`
- `test/integration/BoundValues.test.ts`

## GEN-3 — Transactions in generated methods

A `transaction()` or `withWriter()` in a `@behavior` method is generated as a call of the runtime that takes the body as a function. `retryOnError`, `rollbackOnly`, `retryLimit` and `retryDuration` may be constants or arguments; `connection` is an error when the code is generated. A write inside `withWriter()` fails when it runs.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- GEN-3-01: The generated method runs its statements in a transaction or on the writer.

Verified by:

- `go/litedbmodel_runtime/leaf_transport_db_test.go`
- `python/tests/test_function_leaves.py`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `rust/litedbmodel_runtime/tests/function_leaves.rs`
- `test/integration/FunctionLeaves.test.ts`
- `test/integration/Scopes.test.ts`
- `test/scp/leaves.test.ts`
- `go/examples/usage_test.go`
- `go/litedbmodel_runtime/exec_context_test.go`
- `go/litedbmodel_runtime/function_leaves_livedb_test.go`
- `go/litedbmodel_runtime/leaf_transport_test.go`
- `go/litedbmodel_runtime/tx_boundary_livedb_test.go`
- `go/litedbmodel_runtime/tx_boundary_test.go`
- `php/tests/DynamicWhereTest.php`
- `php/tests/ExamplesTest.php`
- `php/tests/FunctionLeavesTest.php`
- `php/tests/OrmBenchNativeTest.php`
- `python/tests/test_dynamic_where.py`
- `python/tests/test_orm_bench_native.py`

## GEN-4 — Value rules of generated methods

A generated method takes the values as `DBModel` does. A condition value that may be null is an equality or an `IS NULL`, chosen by the value; `undefined` in a condition, or in a key, matches no row, and is not read as null. An optional write value leaves its column unwritten when absent; `user!.x` without a check fails when the row is missing; a value that may be both null and undefined is an error when the code is generated. An empty batch and a relation of no parent send no statement, and an empty batch outside a transaction fails as any write there does (TX-9).

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- GEN-4-01: Each value rule gives the same results as `DBModel`, and as many statements of the same kinds.

Verified by:

- `go/conformance/gen/sqlite/nullable_write_test.go`
- `go/litedbmodel_runtime/statement_leaves_test.go`
- `php/tests/StatementLeavesTest.php`
- `python/tests/test_statement_leaves.py`
- `rust/litedbmodel_runtime/tests/read_leaves.rs`
- `test/integration/NullConditions.test.ts`
- `test/spec-matrix/full/servers.run.ts`
- `test/spec-matrix/values.test.ts`
- `conformance/livedb-run.ts`
- `test/integration/BatchValues.test.ts`
- `test/integration/BoundValues.test.ts`
- `test/integration/ListsInOr.test.ts`
- `test/scp/conformance-vectors.test.ts`

## GEN-4-1 — Dates written by generated code

`new Date()` in a `@behavior` method is written in the form `DBModel` gives the driver: an ISO 8601 UTC string on PostgreSQL and SQLite; on MySQL the local time for a datetime column, as the driver serializes a `Date`. A `Date` for a `date()` column, written or compared, is the date in the time zone where the code runs, on all three databases and in all five languages, as `DBModel` writes it.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/statement_leaves_test.go`
- `php/tests/StatementLeavesTest.php`
- `python/tests/test_statement_leaves.py`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `test/integration/DateColumns.test.ts`
- `test/scp/leaves.test.ts`

## GEN-5 — Keys returned by generated writes

A generated write with `returning: true` returns a `PkeyResult` in the form `DBModel` returns it, `key` and `values`, with one list of key values per row, empty for no row. `key` lists the key columns in TypeScript and the names of the key columns as strings in Go, Python, PHP and Rust. There, for a composite key whose columns have different types, each element of `values` is an instance of a named key row class instead of a list.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- GEN-5-01: The returned keys equal the keys `DBModel` returns.

Verified by:

- `php/tests/OrmBenchNativeTest.php`
- `python/tests/test_orm_bench_native.py`
- `conformance/livedb-run.ts`
- `test/integration/WaysOfWriting.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/scp/lower.test.ts`

## GEN-5-1 — Returned keys read as rows of their declared types

The keys a generated write returns are read from the database as rows of the key columns in the types the model declares, as any row is, and the `values` of the `PkeyResult` are made of those rows. This is one step more than reading them into `values` at once. It is there because a method may go on with the keys, and each then needs its type. What the step takes was measured on 1,000 rows, and is within the spread of the measurement: 52 µs in Python, 41 µs in PHP, 2.4 µs in TypeScript, and no difference in Go. It was not measured in Rust.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

## GEN-6 — Named connections from createDBBase

The variable name of a `createDBBase()` base is the connection name of its models in the generated code, and its `transaction()` is a transaction of that connection.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- GEN-6-01: A model of that base uses the connection registered under that name.

Verified by:

- `go/litedbmodel_runtime/connection_routing_test.go`
- `go/litedbmodel_runtime/leaf_transport_db_test.go`
- `go/litedbmodel_runtime/named_db_dialect_livedb_test.go`
- `go/litedbmodel_runtime/nested_databases_test.go`
- `php/tests/ConnectionRoutingLiveTest.php`
- `php/tests/ConnectionRoutingTest.php`
- `php/tests/DynamicWhereTest.php`
- `php/tests/NestedDatabasesTest.php`
- `php/tests/TxBoundaryTest.php`
- `python/tests/test_connection_routing.py`
- `python/tests/test_connection_routing_livedb.py`
- `python/tests/test_dynamic_where.py`
- `python/tests/test_nested_databases.py`
- `python/tests/test_transaction_boundary.py`
- `rust/litedbmodel_runtime/src/connection_routing.rs`
- `rust/litedbmodel_runtime/src/db_model.rs`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `rust/litedbmodel_runtime/tests/connection_routing.rs`
- `rust/litedbmodel_runtime/tests/nested_databases.rs`
- `test/integration/Scopes.test.ts`
- `test/scp/leaves.test.ts`
- `go/litedbmodel_runtime/connection_routing_livedb_test.go`
- `test/integration/ConnectionRouting.test.ts`
- `test/integration/NamedDbCodegen.test.ts`
- `test/scp/lower.test.ts`

## GEN-6-1 — A connection name that cannot be served

A statement that names a connection that is not registered fails, and so does one that names a connection on a context that holds no registry of connections, instead of running on the one connection the context holds; inside a transaction, a statement that names another database than the one of the transaction fails.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/connection_routing_test.go`
- `go/litedbmodel_runtime/leaf_transport_db_test.go`
- `php/tests/ConnectionRoutingLiveTest.php`
- `php/tests/ConnectionRoutingTest.php`
- `php/tests/DynamicWhereTest.php`
- `python/tests/test_connection_routing.py`
- `python/tests/test_dynamic_where.py`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `test/scp/leaves.test.ts`

## GEN-7 — Generated row type names

A row of all columns of `UserModel` is `User`, one type for a model, whether the method loaded relations of it or not (REL-8); a returned key is `UserPkeyResult`; a row of selected columns (GEN-20) and a value built in a method are named after the method. Types used only between the steps of a method start with `_`, and the steps are not exported. A name that a language keeps for itself (a column `self`, a model `Option`) is written with another name, and two names of a declaration that would be one in the generated code of a language fail when the code is generated, naming both.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- GEN-7-01: The public declarations of the generated code name only the row types and methods of the rules.

Verified by:

- `test/integration/RelationNestedGraph.test.ts`
- `test/scp/conformance-relations.test.ts`
- `test/scp/lower.test.ts`
- `test/unit/RowNames.test.ts`

## GEN-8 — Binding generated code in TypeScript

Importing the generated TypeScript module binds the generated methods under the same calls; it fails at start-up when the models differ from those it was generated from, a value of a declaration that can change (GEN-19-1) not being compared; a failure of a generated method throws the original error; a method returning rows returns instances of the model built once from the driver rows, by code that generation writes beside the module, not made at start-up. Without the import, `DBModel` runs.

Applies to: ts · postgresql, mysql, sqlite

- GEN-8-01: The same calls, with arguments of the declared types, return the same values before and after the import, and a changed model fails at start-up.

Verified by:

- `test/examples/api-generate.test.ts`
- `test/integration/BoundBehaviors.test.ts`
- `test/integration/WaysOfWriting.test.ts`
- `test/scp/same-name.test.ts`
- `test/integration/FindByIdOptions.test.ts`
- `test/integration/JoinedKeys.test.ts`
- `test/integration/RelationLimits.test.ts`
- `test/scp/changed-model.test.ts`

## GEN-8-1 — Values of the bound TypeScript code

Because the bound TypeScript methods return the instances `DBModel` returns, their values are those `find()` reads: an `intArray()` column is a list of numbers and a `json()` column the parsed value. The values of Go, Python, PHP and Rust are those of GEN-12.

Applies to: ts · postgresql, mysql, sqlite

Verified by:

- `test/integration/ArrayColumns.test.ts`
- `test/integration/BigintArray.test.ts`
- `test/integration/BoundColumns.test.ts`
- `test/integration/BoundJson.test.ts`
- `test/integration/LeafValues.test.ts`
- `test/integration/PostgresBit.test.ts`

## GEN-9 — Calls that run on DBModel

A bound call runs on `DBModel` instead when a method-level middleware hook is registered, when the hard limits or the database differ from those it was generated with, or when the method uses a column or an overridden static method the generated code does not handle.

Applies to: ts · postgresql, mysql, sqlite

- GEN-9-01: Each such setting gives the same results with and without the generated code.

Verified by:

- `test/integration/BoundBehaviors.test.ts`

## GEN-10 — Hard limits fixed at generation

`findHardLimit` given to the generate call, or else that of the model, is written into a generated read as a LIMIT of one row more than the limit, and so is `hasManyHardLimit`, or the `hardLimit` of the relation, into the read of a relation; the runtime counts the rows and throws `LimitExceededError` when they exceed the limit. Its `model` is the class of the model that is read, or that declares the relation, and its `count` the limit plus one, also when there are more rows, as in `DBModel`.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- GEN-10-01: A generated read over the limit fails like `DBModel`.

Verified by:

- `rust/litedbmodel_runtime/src/leaves.rs`
- `rust/litedbmodel_runtime/tests/read_leaves.rs`
- `test/scp/leaves.test.ts`
- `go/litedbmodel_runtime/leaf_transport_db_test.go`
- `go/litedbmodel_runtime/statement_leaves_test.go`
- `php/tests/RelationGuardTest.php`
- `php/tests/StatementLeavesTest.php`
- `python/tests/test_hard_limit_guard.py`
- `python/tests/test_statement_leaves.py`
- `test/integration/BoundBehaviors.test.ts`
- `test/integration/EmitterEndToEnd.test.ts`
- `test/scp/lower.test.ts`

## GEN-11 — Argument types of @behavior methods

An integer argument of a `@behavior` method is declared `bigint`, an argument passed to `limit` or `offset` `Int`, and a decimal one `Float`; an argument declared `number` is an error when the code is generated. A generated function of Python and PHP takes an object argument as an instance of the generated class, and refuses a dict or a `\stdClass`. An argument has the declared type in the signature, and one of another type fails the type check of the language: it does not compile in TypeScript, Go and Rust, a type checker reports it in Python, and in PHP the call fails from a file with `strict_types` and static analysis reports it. An argument whose type its column does not take (COL-4) fails the generation, and a text given for a `decimal()` column that writes no number fails when it is given, in every language. The generated code of TypeScript, Python and PHP adds no other check of the type when it runs, and their documents say so.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- GEN-11-01: A plain `number` argument fails generation with a message naming the types to use.

Verified by:

- `test/scp/lower.test.ts`

## GEN-12 — Column types in each language

`text`, `decimal`, `uuid`, `datetime` and `date` are strings, `boolean` a boolean, `bigint` a 64-bit integer, `float` a double, `json` the JSON text, in TypeScript the parsed value (GEN-8-1), and the array families lists; a `TIME` column is a string in the form of the database. A computed `NUMERIC` or `DECIMAL`, such as a sum, is on PostgreSQL and MySQL the same string, with a fraction or without. In TypeScript `passthrough` is the driver value unchanged. In the generated code of the other languages it is a text: an integer as its digits and bytes as their base64; a column of integers is declared `bigint()`.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- GEN-12-01: The values a generated read returns have the type of the mapping.
- GEN-12-02: Bytes written by a generated method are read back as they were written (GEN-12-5).

Verified by:

- `go/litedbmodel_runtime/passthrough_livedb_test.go`
- `go/litedbmodel_runtime/passthrough_test.go`
- `go/litedbmodel_runtime/sqldb_livedb_test.go`
- `go/litedbmodel_runtime/sqldb_test.go`
- `php/tests/PassthroughLiveTest.php`
- `php/tests/PassthroughTest.php`
- `python/tests/test_driver_cells.py`
- `python/tests/test_passthrough.py`
- `python/tests/test_passthrough_livedb.py`
- `rust/litedbmodel_runtime/src/cast.rs`
- `rust/litedbmodel_runtime/tests/cell_values.rs`
- `rust/litedbmodel_runtime/tests/mysql_decode.rs`
- `rust/litedbmodel_runtime/tests/passthrough.rs`
- `rust/litedbmodel_runtime/tests/passthrough_sqlite.rs`
- `rust/litedbmodel_runtime/tests/temporal_text.rs`
- `test/integration/DeclaredTypeContract.test.ts`
- `test/integration/DocumentedBehavior.test.ts`
- `conformance/livedb-run.ts`
- `go/litedbmodel_runtime/leaf_transport_db_test.go`
- `php/tests/CellValuesTest.php`
- `php/tests/SelectStarTest.php`
- `python/tests/test_select_star.py`
- `test/scp/conformance-vectors.test.ts`

## GEN-12-2 — Columns of a type without a declaration on PostgreSQL

On PostgreSQL, a column read without a declared type, as in raw SQL, is read as the text of the database in Go, Python and PHP, and in Rust for the scalar types, `inet`, `cidr`, `macaddr`, `interval`, `bit`, `hstore` and the ranges; in Rust a geometric type, a multirange and any other type of which the driver gives no text fails with an error naming the column, which the SQL avoids with `::text`. A `bytea` is read as its base64 in the four languages, as in a `passthrough` column (GEN-12).

Applies to: ts, go, python, php, rust · postgresql

Verified by:

- `go/litedbmodel_runtime/bytea_sqlite_test.go`
- `go/litedbmodel_runtime/passthrough_livedb_test.go`
- `php/tests/PassthroughLiveTest.php`
- `rust/litedbmodel_runtime/tests/cell_values.rs`

## GEN-12-3 — An optional field left out of a JSON value

In a value written to a `json` column, an optional field that is not given, as `zip?: string`, is not written, in every language; in Go, Python, PHP and Rust, whose types have no form for a field that is not given beside null, a field declared `zip?: string | null` that is not given is written as null.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `conformance/livedb-run.ts`
- `go/litedbmodel_runtime/statement_leaves_test.go`
- `php/tests/StatementLeavesTest.php`
- `python/tests/test_statement_leaves.py`
- `rust/litedbmodel_runtime/tests/read_leaves.rs`
- `test/integration/JsonDocuments.test.ts`
- `test/scp/conformance-vectors.test.ts`

## GEN-12-4 — A value written to a JSON column

In TypeScript a value given to a `json` column is written as the text of its JSON document, a string as a JSON string, by `DBModel` and by the generated code alike. In Go, Python, PHP and Rust a string argument of a `json` column is the text of a document, as a `json` column is read there, and is written as it is; an argument declared as an object or a list is written as its document. A string written in the method itself, not taken as an argument, is written as a JSON string in every language. In every language `dbCast(text, 'jsonb')` writes the text as the document.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/conformance/gen/text_keys/text_keys_test.go`
- `go/litedbmodel_runtime/statement_leaves_test.go`
- `php/tests/StatementLeavesTest.php`
- `php/tests/TextKeysLiveTest.php`
- `python/tests/test_statement_leaves.py`
- `python/tests/test_text_keys_livedb.py`
- `rust/litedbmodel_runtime/tests/read_leaves.rs`
- `rust/litedbmodel_runtime/tests/text_keys.rs`
- `test/integration/JsonDocuments.test.ts`

## GEN-12-5 — Writing bytes

An argument that is written to a column of bytes is declared `Uint8Array`; in Go, Python, PHP and Rust the generated method takes it as base64, the form in which the column is read (GEN-12), in a write of one row and in a batch, on every database. A text that is not base64 fails, and no row of that write is there. An argument declared `unknown` is an error when the code is generated, which says to declare `Uint8Array`.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `conformance/livedb-run.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/scp/leaves.test.ts`

## GEN-13 — Middleware in the generated runtimes

A middleware of Go, Rust, Python and PHP has a hook of each of the nine kinds of `DBModel`, called with the model, `next` and the arguments of the operation (`(model, next, args)`, in Python with the state first). A hook runs around the statement of a generated method: `model` is the name of the model, and the one argument is the call, which tells whether the model has a column and adds conditions, also to the read of the keys before a write on MySQL; adding one to a `create` or a `createMany` is a failure. `next` gives the number of rows read or written, or the count for `count`. A hook that does not call `next` ends the operation, with no row unless it gives some. The call has the values the statement writes: before `next` a hook can set another value for a column the statement writes, and after `next`, or without it, it can give other rows as the result. To set a column the statement does not write, a value that is SQL, a key of an `updateMany`, a column some records leave out, or a value by which MySQL gives the primary keys back is a failure, and nothing is sent. A `query` hook runs, as in TypeScript, around the statement of `find` and `findOne` and around a relation read, with its SQL and parameters, which it may change, and the rows it returns are those of the read; a relation read calls no other kind hook. The `execute` hook receives the final SQL and parameters of every statement and may change them, but for the reads that recover the keys of a write on MySQL (CRUD-4-1), which it does not see.

Applies to: go, python, php, rust · postgresql, mysql, sqlite

- GEN-13-01: A hook of each kind runs, adds a condition, and ends an operation.
- GEN-13-02: A hook sets another value for a column that is written, and gives other rows as the result; a value it cannot set fails, and no statement is sent.

Verified by:

- `go/conformance/livedb/hooks_test.go`
- `go/litedbmodel_runtime/exec_context_test.go`
- `go/litedbmodel_runtime/generated_hooks_test.go`
- `go/litedbmodel_runtime/method_values_test.go`
- `go/litedbmodel_runtime/middleware_livedb_test.go`
- `go/litedbmodel_runtime/middleware_test.go`
- `go/litedbmodel_runtime/mysql_returning_livedb_test.go`
- `php/tests/ExecutionContextSeamTest.php`
- `php/tests/HooksCorpusTest.php`
- `php/tests/MethodHooksLiveTest.php`
- `php/tests/MethodValuesTest.php`
- `php/tests/MiddlewareLiveTest.php`
- `php/tests/MiddlewareTest.php`
- `python/tests/test_exec_context.py`
- `python/tests/test_hooks_corpus.py`
- `python/tests/test_method_hooks_livedb.py`
- `python/tests/test_method_values.py`
- `python/tests/test_middleware.py`
- `python/tests/test_middleware_livedb.py`
- `rust/litedbmodel_runtime/src/exec_context.rs`
- `rust/litedbmodel_runtime/src/middleware.rs`
- `rust/litedbmodel_runtime/tests/generated_hooks.rs`
- `rust/litedbmodel_runtime/tests/livedb_middleware.rs`
- `rust/litedbmodel_runtime/tests/method_values.rs`
- `rust/litedbmodel_runtime/tests/middleware_off.rs`
- `rust/litedbmodel_runtime/tests/mysql_returning.rs`
- `rust/livedb_runner/src/imp/hooks.rs`
- `test/scp/hooked.test.ts`
- `test/scp/value-places.test.ts`

## GEN-13-1 — Positions of an added condition

The position where a middleware adds a condition is fixed when the code is generated, counted in bytes in Go, Rust and PHP, in characters in Python and in UTF-16 code units in TypeScript; PostgreSQL placeholders are numbered after the conditions are added.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/method_values_test.go`
- `go/litedbmodel_runtime/middleware_test.go`
- `php/tests/MethodHooksLiveTest.php`
- `php/tests/MethodValuesTest.php`
- `php/tests/MiddlewareTest.php`
- `python/tests/test_method_hooks_livedb.py`
- `python/tests/test_method_values.py`
- `python/tests/test_middleware.py`
- `rust/litedbmodel_runtime/src/middleware.rs`
- `rust/litedbmodel_runtime/tests/method_values.rs`
- `test/scp/value-places.test.ts`

## GEN-14 — The columns of a read

The SELECT of a read has the `select` of the call, or else the `select` of the model (MODEL-2), also when a relation reads that model, or else `*`; the declared columns are not listed in its place, with a `join` neither. The text of a `select` goes into the statement as it was written, to the letter: names, aliases, spaces and case. The generator reads it for the types alone. The place of a column in a row is taken from the names of the columns that the result came with, once for each result, in every read, a relation, `query()` and a query-based model included; not from the order of the declaration or of the text, and not from an earlier result unless its names are the same. A name is compared as the database returns it, and of two columns of the same name the later one gives the value. In TypeScript a row holds every column of the result, those the model does not declare and the expressions with a name (`COUNT(*) AS n`) included, and a declared column the result does not have is undefined: the row is the same whether the generated code is bound or not. In Go, Python, PHP and Rust a column of `*` that the model does not declare is dropped, since the type of the row has no place for it, and a declared column the result does not have is null where its declaration allows null (`?`) and a failure otherwise. An expression whose name is a declared column has the type of that column there; one whose name is not declared, and one without a name, is an error when the code is generated, which says to declare the column or to write `AS`. A `select` that leaves out the key a relation needs, of the parent or of the child, is such an error too, not an empty relation; in TypeScript only where the method itself reads the relation, and one that the caller of the method reads is what `DBModel` gives.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- GEN-14-01: The statement of a read holds the `select` of the call, or else that of the model read, by a relation too, to the letter, or else `*`.
- GEN-14-02: With a column in the table that the model does not declare, and with a declared column that the table does not have, a read and a relation give the rows that the statement describes.
- GEN-14-03: A `select` without the key a relation needs fails the generation in Go, Python, PHP and Rust, and in TypeScript where the method itself reads the relation; one that the caller of the method reads gives in TypeScript what `DBModel` gives.
- GEN-14-04: Each value is under its own name when the columns of the table are in another order than declared, and after a column was added in the middle or removed between two runs of the same statement on the same connection. In PHP on SQLite this holds from one request to the next: a column that is renamed or moved within a request is given under the name it had when the request first ran the statement.
- GEN-14-05: An expression with a name gives its value under that name; where the name is not declared, or there is none, the generation for Go, Python, PHP and Rust fails and says what to write.

Verified by:

- `go/conformance/gen/select_star/select_star_test.go`
- `go/litedbmodel_runtime/relations_test.go`
- `rust/litedbmodel_runtime/tests/select_star.rs`
- `php/tests/SelectStarTest.php`
- `python/tests/test_select_star.py`
- `test/integration/SelectShapes.test.ts`
- `test/scp/select-star.test.ts`
- `go/conformance/livedb/column_requirements_test.go`
- `php/tests/ColumnRequirementsLiveTest.php`
- `python/tests/test_column_requirements.py`
- `rust/livedb_runner/tests/column_requirements.rs`
- `test/integration/ColumnRequirements.test.ts`
- `test/scp/lower.test.ts`
- `go/conformance/livedb/requirements_test.go`
- `php/tests/RequestRequirementsLiveTest.php`
- `python/tests/test_request_requirements.py`
- `rust/livedb_runner/tests/request_requirements.rs`

## GEN-15 — Assembling a statement at run time

The runtime joins the parts of a statement that are not skipped, does not send a statement whose required part is empty, and converts the placeholders after the statement is complete.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- GEN-15-01: The shared vectors give the same results in every language.

Verified by:

- `go/litedbmodel_runtime/leaf_transport_db_test.go`
- `python/tests/test_conformance_corpus.py`
- `python/tests/test_dynamic_where.py`
- `python/tests/test_statement_leaves.py`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `test/integration/EmitterEndToEnd.test.ts`
- `test/scp/conformance-marks.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/scp/leaves.test.ts`
- `test/scp/lower.test.ts`
- `conformance/livedb-run.ts`
- `go/litedbmodel_runtime/placeholders_test.go`
- `go/litedbmodel_runtime/statement_leaves_test.go`
- `php/tests/DynamicWhereTest.php`
- `php/tests/RenderTest.php`
- `php/tests/StatementLeavesTest.php`

## GEN-16 — Non-null columns

A column property declared without `?` (`email!: string`) has a type that does not hold null in every language, and a NULL read from it by a generated function fails, in TypeScript too; a property with `?` (`name?: string`) holds null (`string | null`). `find` and the other reads of `DBModel` do not check it: they return the null.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- GEN-16-01: The type of such a column is not nullable in each language, and a NULL read from it fails.

Verified by:

- `test/scp/leaves.test.ts`
- `test/scp/lower.test.ts`
- `conformance/livedb-run.ts`
- `test/integration/NullConditions.test.ts`
- `test/scp/conformance-documented.test.ts`
- `test/scp/conformance-vectors.test.ts`

## GEN-17 — No needless copies in generated code

Generated code returns a single result without a list around it, passes rows between its steps without copying them, and gives them a type only once, at the end. A value whose type is fixed (an argument, a row after it has the declared type, a constant) is not turned back into a generic value, except where a leaf declares its argument as one.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- GEN-17-01: The benchmark table shows the generated code against hand-written code of each language.

Verified by:

- `go/litedbmodel_runtime/statement_leaves_test.go`
- `python/tests/test_statement_leaves.py`
- `rust/litedbmodel_runtime/tests/leaf_group_no_row_copy.rs`
- `rust/litedbmodel_runtime/tests/read_leaves.rs`
- `test/scp/lower.test.ts`

## GEN-18 — Only what the methods use is generated

The generated code of a class holds the row types, the key types and the calls of the leaves its methods use, and none of a model, a relation or a feature that no method uses. A relation that the model of a returned row declares counts as used (REL-8).

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- GEN-18-01: No generated file holds a name that is not used.

## GEN-19 — What generation cannot write is refused

Generation takes the forms it knows and fails for every other, naming the place and what to write instead, all places at once. Nothing written in a method is dropped: when a call of the library, an option or a value of the method would not be in the generated code, when the number of placeholders of a statement and of its arguments differ, or when an argument would become text of the statement, generation fails. A value from outside the method is taken only when nothing can change it (GEN-19-1). In Go, Python, PHP and Rust one such form leaves every method ungenerated; in TypeScript the method that has it is not generated and runs as it is, named with the reason, and the others are generated. Only a form named so is passed over: any other failure while generating fails the whole call, in every language, which then writes no file and leaves those of an earlier call as they are.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- GEN-19-01: For each form it cannot write, generation fails with the place and what to write instead.
- GEN-19-02: For each combination of the values left out inside or(), the SQL and the rows are those of DBModel (GEN-19-2).

Verified by:

- `test/scp/lower.test.ts`
- `conformance/livedb-run.ts`
- `test/scp/conformance-vectors.test.ts`

## GEN-19-1 — The values generation keeps

Generation keeps the value of an expression from outside the method in the generated code in four forms and refuses every other, with the place and how to rewrite it: a literal of a string, a number, a boolean or null, or a computation of such values; a `const` or a `static readonly` whose initial value is one of these forms, the default of a destructuring included; a member of an enum whose value is given, not computed; and a member of an object or a list that cannot be changed all the way down (`as const`, or `Object.freeze` on it and on the objects in it). An object that can be changed is refused, a `Date` in a `const` too, also when no file seems to write it; the text of the time in a `const`, given to `new Date(…)` in the method, is kept. How the method names the value makes no difference: an import of any form, a namespace, a destructuring, a property or an index. The same holds for what a declaration gives to a method that uses it, written in the decorator or as a static member: the condition and the order of a relation, the filter, the order and the grouping of a model, and the `QUERY` of a query-based model. Of a function only the form of one `return` is read. When one of them reads a value that can change, in Go, Python, PHP and Rust the generation fails with the place and what to write instead. In TypeScript the generated code of a read asks the model for the condition of a relation and for the filter each time the statement runs, so that its value, the number of its conditions and whether there is one are those of that time; a method that takes an order, a grouping or a `QUERY` of such a value, or writes with such a filter, runs as it is written. For the condition of a relation the failure shows, for that declaration, the two ways to give a value of the request: the column as a part of the key of the relation, and a method that takes the value as an argument and reads with `find`.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `test/scp/changing-places.test.ts`

## GEN-19-2 — SKIP inside or()

A condition inside `or()` whose value may be left out is generated for every language: the statement holds the condition as `DBModel` writes it for each way of leaving values out, and the call keeps one of them, so that the SQL is the one of `DBModel`. Up to four values of one `or()` can be left out; with five or more generation fails and says to divide the method.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

## GEN-20 — Rows of selected columns in Go, Python, PHP and Rust

A method that selects columns, by its own `select` or by the one of the model, returns a type of the columns it read, named after the method; every other method returns the type of the model (GEN-7). So the use of a column that was not read does not compile in Go and Rust and fails in Python and PHP, and is not taken for a value that was read. The type has the methods of the relations whose key it holds. In TypeScript the row is an instance of the model, whose columns that were not read are undefined.

Applies to: go, python, php, rust · postgresql, mysql, sqlite

- GEN-20-01: The use of a column that was not read does not compile in Go and Rust, and fails in Python and PHP.

## LIMIT-1 — Hard limits

`findHardLimit` limits the rows of a `find`; `hasManyHardLimit` the rows of a `hasMany` relation load, counted over all the parents of the load; the `hardLimit` of a relation replaces the latter for it, and null removes it. A limited read asks for one row more than the limit and fails when it gets it. A read that gives its own `limit` is outside the check.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- LIMIT-1-01: A read over the limit fails with `LimitExceededError`, and no more rows than the limit plus one are read.

Verified by:

- `go/litedbmodel_runtime/leaf_transport_db_test.go`
- `go/litedbmodel_runtime/statement_leaves_test.go`
- `php/tests/RelationGuardTest.php`
- `php/tests/StatementLeavesTest.php`
- `python/tests/test_hard_limit_guard.py`
- `python/tests/test_statement_leaves.py`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `rust/litedbmodel_runtime/tests/read_leaves.rs`
- `test/integration/InnerNames.test.ts`
- `test/integration/LazyRelation.test.ts`
- `test/scp/leaves.test.ts`
- `test/unit/LimitConfigScope.test.ts`
- `test/unit/StoredValues.test.ts`
- `go/conformance/gen/sqlite/nullable_write_test.go`
- `test/integration/RelationLimits.test.ts`

## MDB-1 — Database bases

A base class made by `createDBBase()` has its own connections, transaction context and `withWriter()` context, and its models use them; middleware and the model registry are shared by all bases. A `transaction()` of one base inside a transaction of another opens a transaction of its own on its own database, and one of the same base joins (TX-10-2). A model that names no database uses the default one, also inside a transaction of another base.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- MDB-1-01: Models of two bases use their own databases and transactions.

Verified by:

- `go/litedbmodel_runtime/connection_routing_test.go`
- `php/tests/ConnectionRoutingTest.php`
- `python/tests/test_connection_routing.py`
- `rust/litedbmodel_runtime/src/db_model.rs`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `test/integration/MultiDB.test.ts`
- `test/integration/RequestRequirements.test.ts`
- `test/integration/UserPoolRequestScope.test.ts`
- `test/scp/connection-routing.test.ts`
- `test/unit/LimitConfigScope.test.ts`
- `test/unit/TwoDialects.test.ts`
- `test/unit/WithWriterScpRoute.test.ts`
- `go/conformance/livedb/requirements_test.go`
- `go/litedbmodel_runtime/in_transaction_test.go`
- `go/litedbmodel_runtime/named_db_dialect_livedb_test.go`
- `go/litedbmodel_runtime/nested_databases_test.go`
- `php/tests/InTransactionTest.php`
- `php/tests/NestedDatabasesTest.php`
- `php/tests/RequestRequirementsLiveTest.php`
- `php/tests/TxBoundaryTest.php`
- `python/tests/test_in_transaction.py`
- `python/tests/test_nested_databases.py`
- `python/tests/test_request_requirements.py`
- `rust/litedbmodel_runtime/tests/connection_routing.rs`
- `rust/litedbmodel_runtime/tests/in_transaction.rs`
- `rust/litedbmodel_runtime/tests/nested_databases.rs`
- `test/integration/ConnectionRouting.test.ts`

## MODEL-1 — A model class and its column references

`@model(table)` names the table of a class, and `asModel()` returns the class with one column reference for each declared property; conditions, orders and writes name columns through these references.

Applies to: ts · postgresql, mysql, sqlite

- MODEL-1-01: A model class declared with `@model` and `asModel()` reads and writes the rows of its table through its column references.

Verified by:

- `test/examples/api-quickstart.test.ts`
- `test/unit/Column.test.ts`
- `test/unit/Subquery.test.ts`

## MODEL-2 — The default options of a model

`order` is the ORDER BY of `find` when none is given, `select` the columns a read selects, `updateTable` the table that INSERT and UPDATE write, and `group` the GROUP BY of a read. The read of a relation without a `limit` has the `group` of its model, and its `order` where the relation writes none. An option that names columns of the model is a function, evaluated after the model is defined.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- MODEL-2-01: Each option changes the statements of the model as declared.
- MODEL-2-02: A relation without a `limit` is read in the default grouping of its model, with an `order` of its own or without one, and in the default order where it writes none, by `DBModel` and by the generated code alike.

Verified by:

- `test/integration/RelationKeys.test.ts`
- `test/scp/conformance-model-defaults.test.ts`
- `test/scp/makesql-golden.test.ts`
- `conformance/livedb-run.ts`
- `test/scp/conformance-documented.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/unit/decorators.test.ts`
- `test/scp/conformance-relations.test.ts`

## MODEL-3 — Where the model filter applies

The `filter` of a model is added to `find`, `findOne`, `count`, `findById`, `update`, `delete`, `updateMany` and every relation load that reads the model, after the operation's own conditions, as one group joined with AND. An `update` or a `delete` still needs conditions of its own. The filter is not added to `create`, `createMany`, an upsert, `query`, `execute`, or the subquery of `exists` and `inSubquery`.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- MODEL-3-01: Reads, updates, deletes, relation loads and generated code add the filter; creates, upserts, raw SQL and subqueries do not.

Verified by:

- `conformance/livedb-run.ts`
- `test/scp/conformance-filtered-reads.test.ts`
- `test/scp/conformance-model-defaults.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/unit/FindFilterAllOperations.test.ts`
- `test/unit/FindFilterRelations.test.ts`
- `test/unit/OperandGrouping.test.ts`
- `test/scp/conformance-documented.test.ts`

## MODEL-3-1 — Filter columns are not qualified

The columns of a `filter` are written without the table name, because `updateMany` and a composite-key `findById` give the table an alias.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `conformance/livedb-run.ts`
- `test/integration/DocumentedBehavior.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/unit/FindFilterAllOperations.test.ts`

## MODEL-4 — Helpers for instances and lists of rows

`clone` makes a shallow copy of an instance, `assign` copies properties from another object, `toObject` and `toJSON` convert an instance to a plain object, and `fromObject` and `fromObjects` create instances from plain objects; `columnList` lists the values of a column of a list of instances, `hashByProperty` maps the instances by the value of a property, `groupByProperty` groups them by it, and `idList` lists their ids. None of them sends a statement.

Applies to: ts

Verified by:

- `test/integration/Postgres.test.ts`
- `test/unit/GroupByProperty.test.ts`

## MW-1 — Middleware hooks

A middleware made by `createMiddleware` has method hooks (`find`, `findOne`, `findById`, `count`, `create`, `createMany`, `update`, `updateMany`, `delete`) called with the model, `next` and the arguments, a `query` hook called with the SQL and parameters that make instances, and an `execute` hook called for every statement. A hook may pass changed arguments to `next`. `DBModel.use` registers a middleware. The hooks of Go, Python, PHP and Rust are those of GEN-13 and MW-4. `Middleware.run(fn, { inherit: false })` starts a scope without the middlewares registered outside it, and those registered inside it are its own.

Applies to: ts · postgresql, mysql, sqlite

- MW-1-01: Each registered hook runs around the operations of its kind and may change their arguments.
- MW-1-02: In a scope that starts without them, no middleware registered outside runs, and after it they run again.

Verified by:

- `test/integration/TransactionConnection.test.ts`
- `test/unit/Middleware.test.ts`
- `test/unit/MiddlewareScope.test.ts`
- `go/litedbmodel_runtime/tx_control_middleware_test.go`
- `php/tests/TransactionControlMiddlewareLiveTest.php`
- `python/tests/test_transaction_control_middleware.py`
- `rust/litedbmodel_runtime/tests/tx_control_middleware.rs`
- `rust/litedbmodel_runtime/tests/tx_control_middleware_sqlite.rs`
- `test/examples/api-middleware.test.ts`
- `test/integration/MiddlewareHooks.test.ts`
- `test/integration/TransactionControlHooks.test.ts`
- `test/scp/middleware.test.ts`

## MW-1-1 — Transaction control in the execute hook

The `execute` hook of a middleware also receives the statements of transaction control, in every language and in the order they are sent: BEGIN, COMMIT, the SET of the isolation level where it is a statement of its own, and ROLLBACK after a failure, after `rollbackOnly` and before each retry. On MySQL the SET comes before the BEGIN in every language; on PostgreSQL the level is part of the BEGIN in TypeScript and Go (`BEGIN ISOLATION LEVEL …`), and a `SET TRANSACTION ISOLATION LEVEL …` right after it in Python, PHP and Rust. Whether BEGIN, COMMIT and ROLLBACK ran is known from the connection, not from what a hook returns. When a hook does not pass BEGIN on, `transaction()` fails before its function runs, with a message that says so. When a hook does not pass COMMIT or ROLLBACK on, the library sends ROLLBACK on the connection itself, which no hook receives and the logger records, and discards the connection when that fails: a COMMIT not passed on makes `transaction()` fail with nothing saved, and a ROLLBACK not passed on leaves its result as it would be, the error of the function or, with `rollbackOnly`, the value of the function, and with `rollbackOnly` a failure when the ROLLBACK of the library fails too.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/conformance/livedb/hooks_test.go`
- `go/litedbmodel_runtime/logger_sent_sql_test.go`
- `go/litedbmodel_runtime/middleware_test.go`
- `go/litedbmodel_runtime/tx_control_middleware_test.go`
- `php/tests/ConnectionRoutingTest.php`
- `php/tests/HooksCorpusTest.php`
- `php/tests/MiddlewareLiveTest.php`
- `php/tests/TransactionControlMiddlewareLiveTest.php`
- `python/tests/test_connection_routing.py`
- `python/tests/test_hooks_corpus.py`
- `python/tests/test_middleware.py`
- `python/tests/test_middleware_livedb.py`
- `python/tests/test_transaction_control_middleware.py`
- `rust/litedbmodel_runtime/src/middleware.rs`
- `rust/litedbmodel_runtime/tests/connection_settings_sqlite.rs`
- `rust/litedbmodel_runtime/tests/livedb_middleware.rs`
- `rust/litedbmodel_runtime/tests/tx_control_middleware.rs`
- `rust/litedbmodel_runtime/tests/tx_control_middleware_sqlite.rs`
- `rust/livedb_runner/src/imp/hooks.rs`
- `test/integration/ScpMiddleware.test.ts`
- `test/integration/SqliteStatements.test.ts`
- `test/integration/TransactionControlHooks.test.ts`
- `test/scp/leaves.test.ts`
- `test/scp/middleware.test.ts`

## MW-2 — Middleware state

The `state` of a middleware is copied for each request scope and shared by everything the request does; `getCurrentContext()` (`state` in Go, Python, PHP and Rust, in the case of the language) returns it. Outside a request scope each access returns a new copy. A middleware is made and registered by `createMiddleware` and `use` in TypeScript, `create_middleware` and `use` in Python, `createMiddleware` and `use_` in PHP, `create_middleware` and `use_middleware` in Rust, and `NewMiddleware` and `RegisterMiddleware` in Go. One middleware is taken away by the function its registration returns, in Rust by `remove_middleware` and `remove_method_hook`, and all of them by `clearMiddlewares`, in the case of the language; the logger of the configuration stays.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- MW-2-01: Concurrent requests see their own state and state set outside a request does not reach a later one.
- MW-2-02: A middleware taken away, alone or with all the others, does not run after that, and the logger still receives the statements.

Verified by:

- `go/conformance/livedb/hooks_test.go`
- `go/litedbmodel_runtime/method_values_test.go`
- `go/litedbmodel_runtime/middleware_test.go`
- `php/tests/HooksCorpusTest.php`
- `php/tests/MethodValuesTest.php`
- `python/tests/test_hooks_corpus.py`
- `python/tests/test_method_values.py`
- `python/tests/test_middleware.py`
- `rust/litedbmodel_runtime/src/middleware.rs`
- `rust/litedbmodel_runtime/tests/livedb_middleware.rs`
- `rust/litedbmodel_runtime/tests/middleware_off.rs`
- `rust/livedb_runner/src/imp/hooks.rs`
- `test/examples/api-middleware.test.ts`
- `test/integration/TransactionConnection.test.ts`
- `test/scp/hooked.test.ts`
- `test/scp/middleware.test.ts`
- `test/unit/Middleware.test.ts`
- `test/unit/MiddlewareScope.test.ts`
- `php/tests/MiddlewareTest.php`
- `python/tests/test_middleware_livedb.py`
- `test/integration/ConcurrentRequests.test.ts`

## MW-3 — Relation loads and hooks

A relation load calls the `query` hook and none of the method hooks.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- MW-3-01: A relation load runs the query hook and no method hook.

Verified by:

- `test/integration/MiddlewareHooks.test.ts`

## MW-4 — The execution seam of the other runtimes

In Go, Python, PHP and Rust every statement of the runtime, reads, writes, transaction control and relation batches, goes through one execution seam, and no other path sends SQL to the driver; a driver given where a context is expected is wrapped into a context of the same seam. The seam passes the statement through the `execute` hooks of the registered middleware, the one registered first outermost, and runs it on the connection resolved for it; with no middleware registered the SQL and the parameters reach the connection unchanged. A middleware registered inside a middleware scope is seen only inside it, and one registered outside is seen inside too. A scope can start without the middlewares registered outside it, with `WithEmptyMiddlewareScope` in Go, `with_middleware_scope(fn, inherit=False)` in Python, `withMiddlewareScope($fn, inherit: false)` in PHP and `with_middleware_scope_opts(false, f)` in Rust, as with `Middleware.run(fn, { inherit: false })` in TypeScript (MW-1); those registered inside it are its own.

Applies to: go, python, php, rust · postgresql, mysql, sqlite

- MW-4-01: In a scope that starts without them, no middleware registered outside runs, and after it they run again.

Verified by:

- `go/litedbmodel_runtime/leaf_transport_db_test.go`
- `go/litedbmodel_runtime/middleware_test.go`
- `php/tests/ExecutionContextSeamTest.php`
- `php/tests/MiddlewareLiveTest.php`
- `php/tests/MiddlewareTest.php`
- `python/tests/test_connection_routing.py`
- `rust/litedbmodel_runtime/src/middleware.rs`

## MW-5 — The Logger middleware

`Logger` of Go, Python, PHP and Rust is a middleware that records the SQL, the parameters and the time of each statement that passes it. Each request scope collects its own entries, and outside a scope nothing is kept. In TypeScript the `logger` of the configuration (CONF-3) has that part.

Applies to: go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/middleware_test.go`
- `php/tests/MiddlewareLiveTest.php`
- `php/tests/MiddlewareTest.php`
- `python/tests/test_middleware.py`
- `python/tests/test_middleware_livedb.py`
- `rust/litedbmodel_runtime/src/middleware.rs`

## PERF-1 — Prepared statements reused in Go

Each connection of a database that the runtime opened keeps up to 512 prepared statements until it closes, inside and outside a transaction alike: on PostgreSQL pgx keeps them, and so it does for a `*sql.DB` of pgx that the application opened; on MySQL and SQLite the runtime does, on SQLite of single statements that start with SELECT, WITH, VALUES, INSERT, REPLACE, UPDATE or DELETE. On any other `*sql.DB` that the application opened, a statement is prepared when it runs a second time in one request or transaction, and closed before the connection returns. On SQLite, and where a statement is prepared on its second run, RETURNING, PRAGMA and the statements of transaction control are not cached.

Applies to: go · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/leaf_transport_db_test.go`
- `go/litedbmodel_runtime/mysql_stmts_livedb_test.go`
- `go/litedbmodel_runtime/sqlite_conn_test.go`
- `go/litedbmodel_runtime/sqlite_open_test.go`
- `go/litedbmodel_runtime/tx_boundary_test.go`
- `php/tests/PostgresBitLiveTest.php`
- `test/unit/SqliteStatements.test.ts`

## PERF-1-1 — Prepared statements reused in TypeScript on PostgreSQL

The TypeScript path of PostgreSQL makes a SQL text that runs a second time a named prepared statement and reuses it, with an upper bound on the number of names; the statements of transaction control are not named, and a name the server refuses after a change of a table is discarded and made again. The setting `preparedStatements`, `true` when it is not given, sends every statement without a name when it is `false`: those of `DBModel` and of the generated code, on a pool the library makes and on one the application gives. It is of TypeScript on PostgreSQL only.

Applies to: ts · postgresql

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `php/tests/RequestRequirementsLiveTest.php`
- `python/tests/test_request_requirements.py`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/integration/PgStatements.test.ts`
- `test/integration/RequestRequirements.test.ts`

## PERF-1-2 — Prepared statements reused in PHP and Rust

PHP keeps one cache of prepared statements for its `\PDO`, used in and out of a transaction, and prepares each SQL text once, but on SQLite one with a `*` once for each request, so that it has the names the columns have then; Rust on PostgreSQL reuses the prepared statement of each SQL text on each pooled connection, and on SQLite keeps a cache of 128 statements; transaction control is not prepared.

Applies to: php, rust · postgresql, mysql, sqlite

Verified by:

- `php/tests/ExecutionContextSeamTest.php`
- `php/tests/RequestRequirementsLiveTest.php`
- `rust/litedbmodel_runtime/tests/tx_boundary.rs`

## PERF-1-3 — A prepared statement after a column was added or removed

PostgreSQL refuses a prepared statement whose result has other columns than when it was made (SQLSTATE `0A000`). Outside a transaction a statement that was reused and fails so is discarded and sent once more, made again; the state tells it, not the text of the message, and a second failure is given to the caller. A statement that failed outside a transaction has written nothing, so no write is there twice. Inside a transaction such a failure would end it: there a statement whose result is `*` is not a prepared one that is reused, and neither is raw SQL of which that cannot be told; `COUNT(*)` and a product are not such a result. What remains is a column whose type is altered while a transaction uses it, which the documents say.

Applies to: ts, go, python, php, rust · postgresql

## PERF-2 — Rows of the Python runtime

The Python runtime builds the dict of each row with a function made once for each set of column names, with the keys in the order of the columns, instead of zipping the names and the values for every row.

Applies to: python · postgresql, mysql, sqlite

Verified by:

- `python/tests/test_driver_cells.py`

## PERF-3 — Derivations from a statement text in TypeScript

In TypeScript, what a statement derives from its SQL text, such as the read of a raw `DELETE … RETURNING` on MySQL, is derived once for each SQL text, not each time the statement runs.

Applies to: ts · postgresql, mysql, sqlite

Verified by:

- `test/scp/render-placeholders.test.ts`

## PUB-1 — Releases of every runtime

A merge to main that changes the version of `package.json` creates the GitHub release of that version and the Go tag `go/vX.Y.Z`; the release publishes the npm package, the Python runtime to PyPI and the Rust runtime to crates.io, each without a further approval, since the approval of the pull request into main is the release gate and the release environment has no protection rules, and each skipped when the registry already has the version (npm and PyPI do not ask the registry when a published release starts them). Each publish workflow starts on a published release, on a manual dispatch, or after the release workflow, and in the last case first checks that the run is `release.yml` of this repository.

Applies to: ts, file

- PUB-1-01: A release on GitHub comes to its end: the tags are made, and npm, PyPI and crates.io have the version.

## PUB-2 — The version of every runtime

The release version is the `version` of `package.json`; `scripts/sync-versions.mjs` copies it into the manifest and the in-source version of the Python, Rust, Go and PHP runtimes.

Applies to: ts

Verified by:

- `test/unit/RepositoryScripts.test.ts`

## PUB-3 — Module formats of the published entries

Every entry the npm package declares loads with both `require` and `import` from a clean install of the packed tarball; an entry meant for one format only is declared as such.

Applies to: ts

- PUB-3-01: The check that packs the package, installs the tarball and loads the entries that are built comes to its end.

Verified by:

- `test/unit/RepositoryScripts.test.ts`

## QM-1 — Query-based models

The `QUERY` of a model (a string or a `sql` template), or the one given to `withQuery()`, becomes a CTE named after the table of the model, and `find`, `findOne`, `findById` and `count` read from it; the parameters of the query come before those of the conditions. A query-based model takes no writes. The parameters may be arguments of a generated method: they are bound inside the CTE at each call, in every language.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- QM-1-01: Conditions, keys, order and paging apply to the rows of the query.
- QM-1-02: A generated method that takes the parameters of withQuery() as arguments gives the rows DBModel gives, with the parameters inside the CTE, in every language on every database.

Verified by:

- `conformance/livedb-run.ts`
- `test/integration/DocumentedBehavior.test.ts`
- `test/integration/JoinedColumns.test.ts`
- `test/integration/QueryModelKeys.test.ts`
- `test/integration/QueryModelRelation.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/scp/lower.test.ts`
- `test/unit/QueryModel.test.ts`
- `test/unit/SqlFragment.test.ts`
- `test/examples/api-values.test.ts`
- `test/integration/FindByIdOptions.test.ts`
- `test/scp/conformance-documented.test.ts`
- `test/integration/QueryModelRows.test.ts`

## RAW-1 — Model.query

`Model.query(sql, params)` sends the SQL as written, with the placeholders of the database, and returns its rows as instances of the model.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- RAW-1-01: The rows of the SQL come back as model instances.

Verified by:

- `conformance/livedb-run.ts`
- `go/conformance/livedb/requirements_test.go`
- `php/tests/RequestRequirementsLiveTest.php`
- `python/tests/test_request_requirements.py`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/examples/api-values.test.ts`
- `test/scp/conformance-documented.test.ts`
- `test/scp/conformance-vectors.test.ts`

## RAW-2 — DBModel.execute

`DBModel.execute` takes a SQL string with its parameters or a `sql` template and returns the rows and the row count of the statement; the row count of an UPDATE is the number of rows its WHERE matched, whether or not a value changed, on every database and in every language. A write that returns no rows, one that starts with `WITH` too, gives an empty list of rows. On PostgreSQL the SQL written by hand takes its values by `$1`, `$2` and so on as well as by `?`, also a number written twice or out of order, in `DBModel` and in the generated code of every language.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- RAW-2-01: The result holds the rows and the number of rows affected.
- RAW-2-02: On PostgreSQL, SQL with `$1` and `$2`, one of them twice or in another order, reads and writes with the values of those numbers.

Verified by:

- `go/litedbmodel_runtime/method_values_test.go`
- `go/litedbmodel_runtime/mysql_stmts_livedb_test.go`
- `php/tests/PostgresBitLiveTest.php`
- `python/tests/test_middleware_livedb.py`
- `python/tests/test_mysql_returning_livedb.py`
- `python/tests/test_pg_bit_livedb.py`
- `rust/litedbmodel_runtime/src/middleware.rs`
- `rust/litedbmodel_runtime/tests/read_leaves.rs`
- `test/integration/Mysql.test.ts`
- `test/unit/SqlFragment.test.ts`
- `go/conformance/livedb/requirements_test.go`
- `go/litedbmodel_runtime/connection_routing_livedb_test.go`
- `go/litedbmodel_runtime/middleware_test.go`
- `php/tests/ConnectionRoutingLiveTest.php`
- `php/tests/ExecutionContextSeamTest.php`
- `php/tests/MiddlewareLiveTest.php`
- `php/tests/MiddlewareTest.php`
- `php/tests/RequestRequirementsLiveTest.php`
- `python/tests/test_connection_routing_livedb.py`
- `python/tests/test_request_requirements.py`
- `python/tests/test_sqlite_connection.py`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/examples/api-values.test.ts`
- `test/integration/PgValues.test.ts`
- `test/integration/RequestRequirements.test.ts`
- `test/unit/SqliteTransactions.test.ts`
- `go/conformance/gen/text_keys/text_keys_test.go`
- `php/tests/TextKeysLiveTest.php`
- `php/tests/UserConnectionLiveTest.php`
- `python/tests/test_text_keys_livedb.py`
- `rust/litedbmodel_runtime/tests/text_keys.rs`
- `test/integration/TextKeys.test.ts`

## RAW-2-1 — RETURNING in raw SQL on MySQL

On MySQL, raw SQL of an INSERT or UPDATE with RETURNING is sent as it is written, and MySQL refuses it: its failure is the syntax error of the database. Raw SQL of a DELETE with a WHERE and RETURNING returns the deleted rows: the rows its WHERE matches are selected FOR UPDATE, the DELETE without RETURNING runs, and the number deleted is checked against the rows read, in the caller's transaction or in one opened for it, in every language.

Applies to: ts, go, python, php, rust · mysql

Verified by:

- `go/litedbmodel_runtime/mysql_returning_livedb_test.go`
- `php/tests/AbandonedConnectionTest.php`
- `php/tests/CleanupFailureTest.php`
- `php/tests/MysqlReturningLiveTest.php`
- `python/tests/test_cleanup_failures.py`
- `python/tests/test_mysql_returning_livedb.py`
- `rust/litedbmodel_runtime/tests/mysql_returning.rs`
- `test/unit/MysqlDeleteReturningConnection.test.ts`
- `test/unit/RawExecuteRouting.test.ts`

## RAW-2-2 — SAVEPOINT in raw SQL on MySQL

On MySQL, raw SQL runs `SAVEPOINT` and `RELEASE SAVEPOINT` in every language.

Applies to: ts, go, python, php, rust · mysql

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `php/tests/RequestRequirementsLiveTest.php`
- `python/tests/test_request_requirements.py`
- `rust/litedbmodel_runtime/tests/read_leaves.rs`
- `rust/litedbmodel_runtime/tests/tx_boundary.rs`
- `test/integration/RequestRequirements.test.ts`

## RAW-2-3 — The result of DBModel.execute in a generated method

In a `@behavior` method, `rowCount` of what `DBModel.execute` returns can be read, from a constant that holds the result or from the call itself, and is the number `DBModel.execute` gives for the same statement, in every language: 0 for a statement that writes no row, such as DDL. Its `rows` and the result as a whole are refused when the code is generated, because the rows have no declared type; rows are read with `query` or `find`.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `conformance/livedb-run.ts`
- `test/integration/WaysOfWriting.test.ts`
- `test/scp/conformance-vectors.test.ts`

## RAW-3 — Building a SELECT without running it

`buildSelectSQL(conditions, options, params)` builds the SELECT of a model without running it, for a CTE or a subquery, and returns the SQL with `?` placeholders and the list of its parameters.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `test/integration/ColumnConditions.test.ts`

## REL-1 — Relations read for all the parents together

A relation is not a JOIN. For each relation edge, one SELECT, or two in the case of FR-001-06, reads the children of the whole parent page with the deduplicated parent keys bound together; there is no query per parent. A row read through a relation holds the columns `find` gives a row of its model, and no column of the library's own. A row belongs to the parent whose key has the same value; for texts written differently, the database is asked (FR-001-06), but for parents of a hasMany or hasOne whose own keys are held equal to each other, which a unique key does not allow: the rows go to the one written the same. In `DBModel` two `Date` keys are told apart to the millisecond, and two byte strings by their bytes. A key is one column or several, each declared `bigint`, `float`, `decimal`, `boolean`, `text`, `uuid`, `date` or `datetime`, or `passthrough()` with the type of what it holds: it is a key of bytes when that is `Uint8Array`. In generated code a relation of a `passthrough()` column whose type is `unknown` or `any` is not generated. The two columns are declared with the same family (COL-4): a relation of any other two fails, in generated code when it is generated and in `DBModel` when it is first read; `DBModel` tells bytes by the value. Two keys are the same when the database holds the two columns equal, and a UUID held as text, as on MySQL and SQLite, that is written differently is asked for as a text is (FR-001-06). So where a column holds a decimal, a datetime or a UUID as text, as on SQLite, two ways to write one value are two keys, unless the collation of the column takes them for one. A key that is NULL has no related rows. A key that is a number of four bytes, a `FLOAT` of MySQL or a `REAL` of PostgreSQL, is searched for as the number it is read as. In a column of four bytes it finds its rows when four bytes hold that number exactly, as 1.5, and none otherwise, as 0.1. On MySQL, in TypeScript, Python and PHP, and in Go where the read of the parents binds no value, a key of more than six digits, such as 16777216, finds none either, as it is read rounded to six. Where one of the two columns has four bytes and the other eight, the rows are those the database finds for the numbers the keys are read as, and each goes to the parent whose key is read as the same number, or to none: a key of 0.1 in four bytes finds the rows of 0.1 in eight, which the database does not hold equal, and one in eight bytes finds none in four. Where the keys read together are one, the generated code may give it all the rows found.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- REL-1-01: Reading a relation of every row of a page sends one statement per relation edge, or two in the case of FR-001-06.
- REL-1-02: Between two `FLOAT` columns on MySQL, and between two `REAL` columns on PostgreSQL, a relation gives the rows of 1.5, and none for 0.1.
- REL-1-03: Between a column of four bytes and one of eight, `FLOAT` and `DOUBLE` or `REAL` and `DOUBLE PRECISION`, a key of 0.1 in four bytes finds the rows of 0.1 in eight, one of 0.1 in eight, read without another that four bytes round to the same number, finds none in four, and one of 1.5 finds its rows both ways.

Verified by:

- `go/conformance/gen/text_keys/text_keys_test.go`
- `go/conformance/livedb/large_volume_test.go`
- `go/litedbmodel_runtime/grouping_test.go`
- `go/litedbmodel_runtime/leaf_transport_db_test.go`
- `php/tests/DynamicWhereTest.php`
- `php/tests/FloatKeysLiveTest.php`
- `php/tests/GroupingTest.php`
- `php/tests/LargeVolumeLiveTest.php`
- `php/tests/LargeVolumeTest.php`
- `php/tests/MiddlewareTest.php`
- `php/tests/OrmBenchNativeTest.php`
- `php/tests/TextKeysLiveTest.php`
- `python/tests/test_driver_cells.py`
- `python/tests/test_dynamic_where.py`
- `python/tests/test_large_volume.py`
- `python/tests/test_large_volume_livedb.py`
- `python/tests/test_middleware.py`
- `python/tests/test_orm_bench_native.py`
- `python/tests/test_text_keys_livedb.py`
- `rust/litedbmodel_runtime/tests/large_volume.rs`
- `rust/litedbmodel_runtime/tests/large_volume_sqlite.rs`
- `rust/litedbmodel_runtime/tests/leaf_group_no_row_copy.rs`
- `rust/litedbmodel_runtime/tests/relations.rs`
- `test/integration/FourByteKeys.test.ts`
- `test/integration/LargeVolume.test.ts`
- `test/integration/Lists.test.ts`
- `test/integration/RelationKeys.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/scp/leaves.test.ts` — relation read is N+1-free (2 queries) with JSON key param on sqlite + belongsTo grouping
- `test/scp/leaves.test.ts`
- `test/scp/lower.test.ts`
- `test/unit/DateRelationKey.test.ts`
- `test/unit/KeyForms.test.ts`
- `test/unit/ValueLists.test.ts`
- `conformance/livedb-run.ts`
- `test/integration/EmitterEndToEnd.test.ts`
- `test/integration/LazyRelation.test.ts`
- `test/integration/RelationNestedGraph.test.ts`
- `test/scp/conformance-relations.test.ts`

From `test/scp/leaves.test.ts`:

```ts
// @verifies REL-1-01, REL-1-1
test('[REL-1] relation read is N+1-free (2 queries) with JSON key param on sqlite + belongsTo grouping', () => {
  const calls: Call[] = [];
  const { query } = reads(leafHandlers({ exec: contextForConnection(recordingConn(calls)), dialect: 'sqlite' }));
  const posts = query('SELECT id, author_id FROM posts', [], null);
  const ids = keysOf(posts, 'author_id');
  const authors = query('SELECT id, name FROM users WHERE id IN (SELECT value FROM json_each(?))', [ids], null);
  const out = nested(posts, authors, 'author_id', 'id', 'author', true);
  // exactly two SELECTs — the child fetch is one batched `IN (json_each(?))`, never one-per-parent.
  // A read is always exact-integer (`executeSafeIntegers`), so an INTEGER column reads back in bc's `int`
  // model on every dialect; the count is of reads, not of which driver entry point served them.
  expect(calls.filter((c) => c.kind === 'executeSafe').length).toBe(2);
  // the deduped key set binds as ONE JSON string param
  expect(calls[1].params).toEqual(['[10,20]']);
  expect(out.length).toBe(3);
  expect(out[0].author).toMatchObject({ name: 'A' });
  expect(out[2].author).toMatchObject({ name: 'B' });
});
```

## REL-1-1 — How the parent keys of a relation read are bound

The deduplicated parent keys of a relation read are bound on PostgreSQL and SQLite as one parameter, in `DBModel` and in generated code alike: `= ANY($1::type[])` or `unnest` on PostgreSQL and `json_each(?)` on SQLite, with the type of the key taken from the column declaration, or from the column itself for a text and a datetime column of `DBModel` on PostgreSQL, so a key of a `CHAR(n)` column finds its rows. There the statement text does not depend on the number of parents. On MySQL each key is a parameter of its own (SQL-2). Two other ways were not chosen. Following the relations again from the query of the parents, in a WITH, gives children that do not fit the parents when the data changes between two levels, and another statement for each condition of the parents. A temporary table of the keys cannot be made on a read-only replica of PostgreSQL, and costs also for a relation that is not used.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `php/tests/EmptyListLiveTest.php`
- `python/tests/test_empty_lists_livedb.py`
- `rust/litedbmodel_runtime/tests/text_keys.rs`
- `test/integration/DatetimeTimezone.test.ts`
- `test/integration/Lists.test.ts`
- `test/integration/RelationKeys.test.ts`
- `test/integration/ScpDialect.test.ts`
- `test/integration/TextKeys.test.ts`
- `test/scp/leaves.test.ts`
- `test/scp/makesql-golden.test.ts`

## REL-2 — Relation declarations

`hasMany`, `belongsTo` and `hasOne` take a function returning the key pair `[parentColumn, targetColumn]` or a list of pairs for a composite key. A `hasMany` reads as an array, a `belongsTo` and a `hasOne` as one row or null, when the property is awaited. The table of either model may be named with a schema and an alias.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- REL-2-01: Reading a relation of a row returns its related rows.

Verified by:

- `test/integration/RelationKeys.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/unit/StoredValues.test.ts`
- `conformance/livedb-run.ts`
- `test/examples/api-relations.test.ts`
- `test/integration/LazyRelation.test.ts`
- `test/integration/MultiDB.test.ts`
- `test/integration/UuidPk.test.ts`
- `test/scp/conformance-relations.test.ts`
- `test/unit/LazyRelationNullKey.test.ts`
- `test/unit/SameNameModels.test.ts`

## REL-3 — Relation options

The `order` and `where` options of a relation order and filter its rows; `limit` keeps the first rows of that order for each parent key, in SQL.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- REL-3-01: Each option changes the related rows as declared; `limit` counts per parent.

Verified by:

- `test/integration/RelationKeys.test.ts`
- `test/integration/RelationLimits.test.ts`
- `test/integration/WaysOfWriting.test.ts`
- `test/scp/makesql-golden.test.ts`
- `test/unit/ConditionMembers.test.ts`
- `conformance/livedb-run.ts`
- `test/examples/api-relations.test.ts`
- `test/integration/LazyRelation.test.ts`
- `test/integration/QueryModelRelation.test.ts`
- `test/integration/Sqlite.test.ts`
- `test/scp/conformance-relations.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/unit/StoredValues.test.ts`

## REL-4 — Relation property forms

Under legacy decorators a relation is declared `declare name: Promise<…>`; under standard decorators `name!: Promise<…>`, and the library removes the class field that would hide the relation. The ESLint plugin reports the form that does not fit the protocol, columns of another model in a condition, and column names written as text.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- REL-4-01: Both forms load the relation under their protocol, and the plugin reports the wrong one.

Verified by:

- `test/unit/decorator-protocols.test.ts`
- `test/unit/EslintPlugin.test.ts`

## REL-5 — No statement for no parent

A relation load for no parent row sends no statement and gives each relation its empty value.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- REL-5-01: No statement reaches the database for an empty parent list.

Verified by:

- `go/litedbmodel_runtime/relations_test.go`
- `php/tests/RelationsTest.php`
- `python/tests/test_relations.py`
- `rust/litedbmodel_runtime/tests/empty_lists.rs`
- `rust/litedbmodel_runtime/tests/relations.rs`
- `test/integration/BoundBehaviors.test.ts`
- `test/scp/lower.test.ts`
- `test/integration/EmptyLists.test.ts`

## REL-6 — Concurrent first reads of a relation

When the rows of one batch read the same relation at the same time before it is loaded (for example in `Promise.all`), the relation is loaded once for the whole batch and every read waits for that one load. Two uses do not wait for the read of another one: a use inside a transaction reads by itself when the read was started outside it, since that read may wait for the connection the transaction holds; and in Go a use whose reader was cancelled by its own context reads again instead of failing with it.

Applies to: ts, go, python, rust · postgresql, mysql, sqlite

- REL-6-01: Uses of a relation at the same time send the statements of one use.

Verified by:

- `go/litedbmodel_runtime/relations_test.go`
- `python/tests/test_relations.py`
- `rust/litedbmodel_runtime/tests/relations.rs`
- `test/integration/LazyRelation.test.ts`

## REL-7 — Discarding loaded relations

`clearRelationCache()` discards the relations loaded for an instance and for its context, so the next access reads them from the database again. Nothing else discards them: a relation that was read inside a transaction gives what was read also after the transaction was rolled back.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/relations_test.go`
- `php/tests/RelationsTest.php`
- `php/tests/SelectStarTest.php`
- `python/tests/test_relations.py`
- `rust/litedbmodel_runtime/tests/relations.rs`
- `test/integration/LazyRelation.test.ts`

## REL-8 — Relations read from the returned rows

A relation of the model of a returned row that the method did not load is read when it is first used, in every language. That reads it for all the rows the same read returned, by the statement the method would send if it loaded the relation (two in the case of FR-001-06), on the connection, through the hooks and within the request scope of an ordinary read; later uses send nothing, and a load that failed is tried again at the next use. A relation of the rows so read is read in the same way. In Go it is a method of the row that takes the context (`user.Posts(ctx)`), in Rust a method (`user.posts()`), in Python a property (`user.posts`), in PHP a method (`$user->posts()`), and in TypeScript the property of the model. A relation the method loaded is read in the same way and sends nothing: to load it in the method only reads it before, and changes neither the type of the row nor the caller. What a row holds to read its relations is one reference, only in a row whose model declares a relation. Nothing else is done for a relation nobody uses: a read makes one group of the rows it returns and puts the reference to it in each row; in Python and PHP the group of a read of one row too is made at the first use. In TypeScript and Go the group names the rows, and in Python and PHP the values they were read as, and copies nothing of them; the keys are taken from there when a relation is first used. In Rust, where the rows are the application's own, the group has a copy of their key columns, made when they are read. A row whose key is not among those taken, as one the application changed or copied, is read for by itself. In Go a write of a key column of one of the rows in another goroutine has to end before a relation of any is used, or the two are a race. The reference is no part of the JSON of the row, which has the columns only, whether a relation was read or not. In Go two rows of different reads are not equal by `==`, and a row is made with the names of its fields; in PHP `==` compares the reference too; in Rust the row is a struct of the crate of the application, with one field more, `_row`, which holds the reference: it is made with `User { id, name, ..Default::default() }` and taken apart with `let User { id, name, .. }`, and `==` and `{:?}` leave the field out. Rows are compared by their columns.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- REL-8-01: The first use of a relation of one of the returned rows sends one statement for all of them, or two in the case of FR-001-06, and the second use none.
- REL-8-02: The JSON of a row has its columns only, whether a relation of it was read or not.
- REL-8-03: For relations nobody uses, a read does nothing for each row but put in it one reference to what the rows share; in Rust, where the rows are given to the application to own, it also copies the key columns of the relations, once for each row. Read for 1, 100, 1,000 and 10,000 rows, in each language, with and without relations.
- REL-8-04: The number of allocations such a read makes more than that of the model without relations does not depend on the number of rows.

Verified by:

- `go/examples/usage_test.go`
- `go/litedbmodel_runtime/relations_test.go`
- `php/tests/ExamplesTest.php`
- `php/tests/FloatKeysLiveTest.php`
- `php/tests/RelationsTest.php`
- `python/tests/test_examples.py`
- `python/tests/test_relations.py`
- `rust/litedbmodel_runtime/tests/examples.rs`
- `rust/litedbmodel_runtime/tests/relations.rs`
- `test/examples/api-generate.test.ts`
- `conformance/livedb-run.ts`
- `test/scp/conformance-vectors.test.ts`

## REQ-1 — Request scopes

SQL runs only inside a request scope: an HTTP request, or the function given to `Middleware.run()`. The scope of an HTTP request opens by itself on a Node HTTP server, with the context of a `net/http` request in Go, and in Python for an application of Starlette, FastAPI, Django (ASGI and WSGI) or Flask, whose entry point `DBModel.set_config` and `create_db_base` wrap; it opens by one line where the application starts for another ASGI application in Python (`LiteDBModelMiddleware`). In Rust, where nothing tells the library when a request begins and ends, each request is wrapped, in one of two ways: `LiteDBModelLayer` (tower), registered in axum, opens a scope for each request it is given and closes it at its end, and the handler runs its SQL in `blocking(…)`, which carries the scope to the thread the SQL runs on; or, without the layer, the handler runs its SQL in `blocking(move || Middleware::run(|| …))`, in another framework or where the application decides what the scope holds. A `transaction()` or a `withWriter()` called outside one is a scope of its own, so it needs no `Middleware.run()` around it. Other SQL fails. In PHP the process is the scope only where the server ends or resets it with the request (FPM, CGI, the Apache module, LiteSpeed, FrankenPHP, which was not run, and the built-in server); in the CLI, a scope is opened as in the other languages. Which PHP processes are supported is said by FR-006-04.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- REQ-1-01: SQL outside a scope fails with `SqlOutsideScopeError`.

Verified by:

- `go/examples/usage_test.go`
- `go/litedbmodel_runtime/caller_tx_test.go`
- `go/litedbmodel_runtime/connection_routing_test.go`
- `php/tests/ConnectionRoutingTest.php`
- `python/tests/test_connection_routing.py`
- `python/tests/test_connection_routing_livedb.py`
- `python/tests/test_examples.py`
- `python/tests/test_web_applications.py`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `rust/litedbmodel_runtime/tests/connection_routing.rs`
- `rust/litedbmodel_runtime/tests/doc_examples.rs`
- `rust/litedbmodel_runtime/tests/examples.rs`
- `rust/litedbmodel_runtime/tests/web_request_scope.rs`
- `test/unit/RequestConnections.test.ts` — (e) SQL in a request whose end is not known (done form, outside HTTP) is an SqlOutsideScopeError
- `test/unit/RequestConnections.test.ts` — (e) a read outside any request scope is an SqlOutsideScopeError that names the line to add
- `test/unit/RequestConnections.test.ts` — (e) a transaction outside any request scope is a request scope of its own
- `test/unit/RequestConnections.test.ts`

From `test/unit/RequestConnections.test.ts`:

```ts
it('[REQ-1] (e) a read outside any request scope is an SqlOutsideScopeError that names the line to add', async () => {
  const { Account, reader } = makeDb();
  const read = outsideAnyScope(() => Account.find([[Account.id, 1]]));
  await expect(read).rejects.toBeInstanceOf(SqlOutsideScopeError);
  await expect(read).rejects.toThrow("fastify.addHook('onRequest', (req, reply, done) => Middleware.run(done))");
  expect(reader.acquired()).toBe(0);
});
```

## REQ-2 — One connection per pool

A request holds one connection per pool it uses, takes none from a pool it does not use, and gives it back when the request ends. Its statements run on it one at a time, and one outside a transaction waits until the transaction ends. What the function of the transaction runs is inside it, in Go when it is given the context the function receives. A statement that runs after the request ended does not fail: it takes a connection of its own, of the writer when the request had used the writer. A `*sql.DB` the application gives in Go is such a pool too; when its limit is one connection, each statement outside a transaction takes that connection and gives it back, so a transaction the application begins on the same `*sql.DB` inside the request can run. On such a pool the wait for the end of a transaction is at most 30 seconds, or until an earlier deadline of the context. In Rust, a `Driver` the application implements itself gives and takes back a connection for each call instead. PHP, which has no pool, opens the connection of a database when a statement first uses it; a wrong value of the configuration still fails when it is set. A PHP process runs one unit of work at a time: while a `Fiber` is suspended inside a transaction or a request scope it opened, a statement from elsewhere, on any database, and a scope or a transaction opened there fail before anything is sent, with `ConcurrentFiberError`.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- REQ-2-01: The statements of a request take one connection, given back at its end.

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `go/litedbmodel_runtime/connection_routing_livedb_test.go`
- `go/litedbmodel_runtime/connection_routing_test.go`
- `go/litedbmodel_runtime/leaf_transport_db_test.go`
- `go/litedbmodel_runtime/mysql_stmts_livedb_test.go`
- `go/litedbmodel_runtime/tx_boundary_test.go`
- `php/tests/ConcurrentFiberLiveTest.php`
- `php/tests/ConnectionRoutingLiveTest.php`
- `php/tests/SlimRequestTest.php`
- `python/tests/test_connection_routing.py`
- `python/tests/test_connection_routing_livedb.py`
- `python/tests/test_web_applications.py`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `rust/litedbmodel_runtime/src/livedb.rs`
- `rust/litedbmodel_runtime/tests/connection_routing.rs`
- `rust/litedbmodel_runtime/tests/nested_transaction.rs`
- `rust/litedbmodel_runtime/tests/web_request_scope.rs`
- `test/integration/MultiDB.test.ts`
- `test/integration/ScpMiddleware.test.ts`
- `test/integration/UserPoolRequestScope.test.ts`
- `test/unit/RequestConnections.test.ts` — (a) three statements take one connection, given back after the request settles
- `test/unit/RequestConnections.test.ts` — (b) the pool of a database the request does not use is never taken from
- `test/unit/RequestConnections.test.ts` — (d) statements issued together run one at a time on the connection
- `test/unit/ScpTransactionSafety.test.ts`
- `go/conformance/livedb/concurrency_test.go`
- `php/tests/ConnectionRoutingTest.php`
- `test/integration/ConnectionRouting.test.ts`
- `test/integration/FastifyRequestScope.test.ts`
- `test/unit/RequestConnections.test.ts`

From `test/unit/RequestConnections.test.ts`:

```ts
it('[REQ-2] (a) three statements take one connection, given back after the request settles', async () => {
  const { Account, reader } = makeDb();
  await request(async () => {
    await Account.find([[Account.id, 1]]);
    await Account.find([[Account.id, 1]]);
    await Account.find([[Account.id, 1]]);
    expect(reader.acquired()).toBe(1);
    expect(reader.released).toEqual([]);
  });
  expect(reader.acquired()).toBe(1);
  expect(reader.released).toEqual([false]);
});
```

## REQ-3 — The writer after it was used

After a request has used the writer of a database, its later statements use the writer.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/conformance/livedb/concurrency_test.go`
- `go/litedbmodel_runtime/connection_routing_test.go`
- `php/tests/ConnectionRoutingTest.php`
- `python/tests/test_connection_routing_livedb.py`
- `rust/litedbmodel_runtime/tests/connection_routing.rs`
- `test/unit/RequestConnections.test.ts`
- `test/unit/RequestConnections.test.ts` — (c) after the writer is used, reads go to the same writer connection to the end of the request

From `test/unit/RequestConnections.test.ts`:

```ts
it('[REQ-3] (c) after the writer is used, reads go to the same writer connection to the end of the request', async () => {
  const { Account, reader, writer } = makeDb({ split: true });
  await request(async () => {
    await Account.find([[Account.id, 1]]);
    await Account.transaction(async () => {
      await Account.execute(UPDATE);
    });
    await Account.find([[Account.id, 1]]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await Account.find([[Account.id, 1]]);
  });
  expect(reader.served).toEqual([`reader#1: ${SELECT}`]);
  expect(writer.served).toEqual([
    'writer#1: BEGIN',
    `writer#1: ${UPDATE}`,
    'writer#1: COMMIT',
    `writer#1: ${SELECT}`,
    `writer#1: ${SELECT}`,
  ]);
  expect(reader.acquired()).toBe(1);
  expect(writer.acquired()).toBe(1);
  expect(reader.released).toEqual([false]);
  expect(writer.released).toEqual([false]);
});
```

## REQ-4 — Nested request scopes

`Middleware.run()` inside a request that holds connections uses the same connections; they are given back when the outer scope ends.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/connection_routing_test.go`
- `php/tests/ConnectionRoutingTest.php`
- `python/tests/test_connection_routing.py`
- `rust/litedbmodel_runtime/tests/connection_routing.rs`
- `rust/litedbmodel_runtime/tests/web_request_scope.rs`
- `test/unit/RequestConnections.test.ts`
- `test/unit/RequestConnections.test.ts` — (j) Middleware.run(async) inside Middleware.run(async) uses the outer request\'s connection, given back at the outer end only
- `test/unit/RequestConnections.test.ts` — (k) Middleware.run started after the enclosing request ended has a request of its own

From `test/unit/RequestConnections.test.ts`:

```ts
it('[REQ-4] (j) Middleware.run(async) inside Middleware.run(async) uses the outer request\'s connection, given back at the outer end only', async () => {
  const { Account, reader } = makeDb();
  const releasedAtInnerEnd: boolean[][] = [];
  await request(async () => {
    await Account.find([[Account.id, 1]]);
    await Middleware.run(async () => {
      await Account.find([[Account.id, 1]]);
    });
    releasedAtInnerEnd.push([...reader.released]);
    await Account.find([[Account.id, 1]]);
  });
  expect(releasedAtInnerEnd).toEqual([[]]);
  expect(reader.acquired()).toBe(1);
  expect(reader.released).toEqual([false]);
  expect(reader.served).toEqual([`reader#1: ${SELECT}`, `reader#1: ${SELECT}`, `reader#1: ${SELECT}`]);
});
```

## RW-1 — Routing reads and writes

With `writerConfig`, a statement inside `transaction()` runs on the writer and a read outside one on the reader; without it, both use the one configured database.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- RW-1-01: The statements reach the connection their kind is routed to.

Verified by:

- `go/litedbmodel_runtime/exec_context_test.go`
- `php/tests/ExecutionContextSeamTest.php`
- `python/tests/test_connection_routing.py`
- `python/tests/test_exec_context.py`
- `rust/litedbmodel_runtime/src/connection_routing.rs`
- `rust/litedbmodel_runtime/src/exec_context.rs`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `rust/litedbmodel_runtime/tests/connection_routing.rs`
- `test/integration/MultiDB.test.ts`
- `test/scp/leaves.test.ts`
- `test/unit/RequestConnections.test.ts`
- `go/litedbmodel_runtime/connection_routing_livedb_test.go`
- `go/litedbmodel_runtime/connection_routing_test.go`
- `go/litedbmodel_runtime/leaf_transport_test.go`
- `php/tests/ConnectionRoutingLiveTest.php`
- `php/tests/ConnectionRoutingTest.php`
- `php/tests/DynamicWhereTest.php`
- `python/tests/test_connection_routing_livedb.py`
- `python/tests/test_dynamic_where.py`
- `test/integration/ConnectionRouting.test.ts`

## RW-2 — Reads after a commit

Once a request has used the writer of a database, it uses the writer for that database until the request ends, while other requests keep reading from the reader; the next request does not inherit it.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- RW-2-01: The reads of a request after its commit reach the writer while other requests read from the reader.

Verified by:

- `go/litedbmodel_runtime/connection_routing_livedb_test.go`
- `go/litedbmodel_runtime/connection_routing_test.go`
- `php/tests/ConnectionRoutingLiveTest.php`
- `python/tests/test_connection_routing.py`
- `python/tests/test_connection_routing_livedb.py`
- `rust/litedbmodel_runtime/src/connection_routing.rs`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `rust/litedbmodel_runtime/tests/connection_routing.rs`
- `test/integration/ConnectionRouting.test.ts`
- `test/unit/RequestConnections.test.ts`
- `go/conformance/livedb/concurrency_test.go`
- `php/tests/ConnectionRoutingTest.php`
- `python/tests/test_dynamic_where.py`
- `test/integration/ConcurrentRequests.test.ts`

## RW-3 — withWriter

The reads inside `withWriter()` run on the writer, and a write inside it fails.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- RW-3-01: A read inside `withWriter()` reaches the writer and a write fails with `WriteInReadOnlyContextError`.

Verified by:

- `go/litedbmodel_runtime/connection_routing_livedb_test.go`
- `go/litedbmodel_runtime/connection_routing_test.go`
- `go/litedbmodel_runtime/leaf_transport_db_test.go`
- `go/litedbmodel_runtime/tx_boundary_test.go`
- `php/tests/ConcurrentFiberLiveTest.php`
- `php/tests/ConnectionRoutingLiveTest.php`
- `php/tests/ConnectionRoutingTest.php`
- `php/tests/DynamicWhereTest.php`
- `php/tests/TxBoundaryLiveTest.php`
- `php/tests/TxBoundaryTest.php`
- `python/tests/test_connection_routing.py`
- `python/tests/test_connection_routing_livedb.py`
- `python/tests/test_dynamic_where.py`
- `python/tests/test_transaction_boundary.py`
- `python/tests/test_tx_options.py`
- `rust/litedbmodel_runtime/src/exec_context.rs`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `rust/litedbmodel_runtime/src/tx_options.rs`
- `rust/litedbmodel_runtime/tests/connection_routing.rs`
- `rust/litedbmodel_runtime/tests/tx_isolation.rs`
- `test/integration/ConnectionRouting.test.ts`
- `test/integration/MultiDB.test.ts`
- `test/integration/TxBoundary.test.ts`
- `test/scp/connection-routing.test.ts`
- `test/scp/leaves.test.ts`
- `test/scp/tx-completeness.test.ts`
- `test/unit/ExecutionContexts.test.ts`
- `test/unit/TransactionSafety.test.ts`
- `test/unit/WithWriterScpRoute.test.ts`

## SEC-1 — The functions that write raw SQL

Text is written into a statement at the places named here and at no other; every other value is sent as a parameter. A place that is added is added here, with what may be written there. What the application writes as SQL is written as it is: the text of a raw statement, of a query-based model, and of a condition given as a text; the text of `sql.raw`, `dbRaw`, `dbImmediate` and `dbDynamic`; the strings of the `order`, `select`, `group`, `append`, `tableName`, `join` and `cte` options; the names of the tables and columns a model declares; and the name of a type given to `dbCast`, `pgIntArray` and `pgStringArray`. A number is written where it is part of the text: `LIMIT` and `OFFSET`, and the `limit` and the `hardLimit` of a relation, only as a safe integer of 0 or more; the scale of a `DECIMAL(65,s)` on MySQL, only as an integer from 0 to 30 counted from the value, whose own text is a parameter; and the numbers of the helpers of `litedbmodel/drivers`, only when finite. A word is written only as one of those the library has: the unit of the helper of a time from now, and the isolation level of a transaction. The unit of a day from now is a parameter on PostgreSQL. The JSON values and the lists of texts of the helpers are encoded as a literal (SEC-3). The `charset` on MySQL, in TypeScript, Go and PHP, and the `queryTimeout` on MySQL are written as the application configured them, in Go by its driver.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `conformance/livedb-run.ts`
- `python/tests/test_request_requirements.py`
- `test/integration/DayAfter.test.ts`
- `test/integration/RelationLimits.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/scp/makesql-bc-integration.test.ts`
- `test/unit/DBValues.test.ts`
- `test/unit/PageCountInjection.test.ts`
- `test/unit/SqlFragment.test.ts`

## SEC-2 — Failures carry the statement without its values

On MySQL, the failure of a statement does not carry the values of its parameters: the `sql` of TypeScript is the statement as it was passed, the message of a failure of Rust has the statement as it was sent, with its placeholders, and the failures of Go, Python and PHP have no statement. The message of the server is given as it is.

Applies to: ts, go, python, php, rust · mysql

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `php/tests/RequestRequirementsLiveTest.php`
- `python/tests/test_request_requirements.py`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/integration/ConnectionErrorRetry.test.ts`

## SEC-3 — The value helpers of litedbmodel/drivers

The helpers `litedbmodel/drivers` exports for each database give an immediate SQL value (the current time, NULL, TRUE, FALSE, a time or a day from now, an array or a JSON value), the TypeScript type of a SQL type, and the cast of a placeholder. They write their value into the text of the statement encoded as a literal of the database: on SQLite every quote of a JSON text is doubled, on MySQL the JSON text is the hexadecimal literal of its UTF-8 bytes, and a number that is not finite is an error.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `test/integration/DayAfter.test.ts`
- `test/unit/LiteralHelperEncoding.test.ts`

## SEC-4 — Failures of a conversion do not hold the value

A failure to convert a value names the column or the argument where it is known, the type expected, and the type received. The message does not hold the value. A failure raised by the driver or the database is passed on as it is.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/conversion_failures_test.go`
- `php/tests/ConversionFailuresTest.php`
- `python/tests/test_statement_leaves.py`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `rust/litedbmodel_runtime/src/livedb.rs`
- `test/unit/ConversionFailures.test.ts`

## SQL-1 — Placeholders after the statement is final

On every database a `?` inside a string literal, a quoted identifier, a comment or a dollar-quoted string of PostgreSQL is not a placeholder. On PostgreSQL the others are turned into `$N` once, after the statement is final.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `conformance/livedb-run.ts`
- `go/litedbmodel_runtime/placeholders_test.go`
- `go/litedbmodel_runtime/runtime_test.go`
- `php/tests/RenderTest.php`
- `php/tests/UserConnectionLiveTest.php`
- `python/tests/test_render.py`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `rust/litedbmodel_runtime/src/sql_render.rs`
- `test/scp/conformance-vectors.test.ts`
- `test/scp/leaves.test.ts`
- `test/scp/placeholders.test.ts`
- `test/scp/placeholders.test.ts` — %s
- `test/scp/render-placeholders.test.ts`
- `test/scp/render-placeholders.test.ts` — DECISIVE — a `?` inside a string literal is NOT converted
- `test/unit/QuotedPlaceholder.test.ts`

From `test/scp/render-placeholders.test.ts`:

```ts
it('[SQL-1] DECISIVE — a `?` inside a string literal is NOT converted', () => {
  // the naive `replace(/\?/g)` would wrongly emit `note = '$1' AND x = $2`
  expect(renderPlaceholders("WHERE note = 'what?' AND x = ?", 'postgres')).toBe(
    "WHERE note = 'what?' AND x = $1",
  );
});
```

## SQL-1-1 — JSONB operators with a question mark

The PostgreSQL JSONB operators `?`, `?|` and `?&` cannot be told apart from a placeholder; a statement calls `jsonb_exists`, `jsonb_exists_any` and `jsonb_exists_all` instead.

Applies to: ts, go, python, php, rust · postgresql

Verified by:

- `go/litedbmodel_runtime/empty_list_livedb_test.go`
- `php/tests/EmptyListLiveTest.php`
- `python/tests/test_empty_lists_livedb.py`
- `rust/litedbmodel_runtime/tests/empty_lists.rs`
- `test/integration/PgValues.test.ts`

## SQL-1-2 — Numbered placeholders out of order

A PostgreSQL statement written with `$1`, `$2` and so on receives the values by their numbers, in whatever order and however often they are written, in every language, also in PHP and Python, whose drivers take positional placeholders.

Applies to: ts, go, python, php, rust · postgresql

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `php/tests/RenderTest.php`
- `php/tests/UserConnectionLiveTest.php`
- `python/tests/test_middleware_livedb.py`
- `python/tests/test_render.py`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/integration/RequestRequirements.test.ts`

## SQL-2 — Lists as one parameter on PostgreSQL and SQLite

A list — the values of a condition, the keys of `findById` and of a relation read, and the rows of `createMany` and `updateMany`, on PostgreSQL the values of each of their columns — is bound on PostgreSQL and SQLite as one parameter whatever its length, in `DBModel` and in generated code, with or without middleware; there the statement text does not depend on the length of the list. On MySQL, which can read such a parameter again for each row of a table, each value of a list is a parameter of its own, `IN (?, ?, …)`, in a condition, in the keys of `findById` and of a relation read, and in the rows of a `createMany` and an `updateMany` of `DBModel`; the generated code binds those rows as one JSON text that the statement reads with `JSON_TABLE(?, …)`. In Go, PHP and Rust a statement takes no more than 65,535 parameters there, and one with more fails, also the read of a relation for more keys than that. A list in which MySQL could take one value for another is compared exactly there too: numbers given as text for a `decimal()` column or of 16 digits or more, in a tuple also those with a fraction, each of which can take more than one parameter, and times with an offset, each of which takes one. On MySQL the rows of a `createMany` of `DBModel` are `VALUES (?, …), (?, …)`, and those of an `updateMany` a join with `VALUES ROW(?, …), …`. On PostgreSQL and SQLite a list of tuples that each hold a value of every column is always one parameter, on PostgreSQL one for each column. A list of byte strings is one parameter too: an array on PostgreSQL, or a text of their digits for the keys of a relation read, and on SQLite a JSON text of them that the statement decodes. A list that holds a SQL value such as `dbNow()` cannot be one parameter, in a condition or in the rows of a `createMany`, nor can one that holds byte strings beside other values, nor, in `DBModel` on SQLite and but for the keys of a relation read, one that holds a number beyond 1e115 or, 0 apart, below 1e-80 in size, whose last digits SQLite 3.47 to 3.51 reads wrong out of a JSON text: its values are bound one by one. That is of the conditions the library writes. One of `DBModel` written as text is sent as it is written: its list is one parameter where the text ends with the `IN (?)`, and is bound one by one, `?, ?, ?`, where the text goes on after it or holds it in parentheses. On MySQL only, a list may stand at an `IN (?)` of a text with more than one `?`: the driver writes out its values, and the text of the statement keeps the one `?`. A list in which a tuple has another number of values than the columns, or holds `SKIP`, is a mistake in the call and is written value by value: the database refuses the wrong number of values, and `SKIP`, which leaves nothing out there, is refused or compared as a value, as the database and its driver take it. An empty list matches no row. On PostgreSQL and SQLite the statement is another text than for the other lists of the operation when the list is empty, on SQLite, when its values are byte strings, when it holds byte strings beside other values or a SQL value, in `DBModel` on SQLite when it holds such a number, and when a tuple of it has another number of values or holds `SKIP`. On PostgreSQL the type of the parameter is given without reading the table, so a role that may only INSERT can use `createMany`.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `conformance/livedb-run.ts`
- `go/conformance/gen/text_keys/text_keys_test.go`
- `go/conformance/livedb/large_volume_test.go`
- `go/litedbmodel_runtime/decimal_list_test.go`
- `go/litedbmodel_runtime/empty_list_livedb_test.go`
- `go/litedbmodel_runtime/leaf_transport_test.go`
- `go/litedbmodel_runtime/list_floats_test.go`
- `go/litedbmodel_runtime/mysql_numbers_livedb_test.go`
- `go/litedbmodel_runtime/sqldb_test.go`
- `go/litedbmodel_runtime/value_lists_test.go`
- `php/tests/EmptyListLiveTest.php`
- `php/tests/FloatTextTest.php`
- `php/tests/LargeVolumeLiveTest.php`
- `php/tests/LargeVolumeTest.php`
- `php/tests/ListFloatsTest.php`
- `php/tests/MysqlNumbersLiveTest.php`
- `php/tests/RenderTest.php`
- `php/tests/TextKeysLiveTest.php`
- `php/tests/ValueListsTest.php`
- `python/tests/test_empty_lists_livedb.py`
- `python/tests/test_large_volume.py`
- `python/tests/test_large_volume_livedb.py`
- `python/tests/test_mysql_numbers_livedb.py`
- `python/tests/test_orm_bench_native.py`
- `python/tests/test_render.py`
- `python/tests/test_statement_leaves.py`
- `python/tests/test_text_keys_livedb.py`
- `python/tests/test_value_lists.py`
- `rust/litedbmodel_runtime/src/livedb.rs`
- `rust/litedbmodel_runtime/src/sql_render.rs`
- `rust/litedbmodel_runtime/src/value_codec.rs`
- `rust/litedbmodel_runtime/tests/decimal_list.rs`
- `rust/litedbmodel_runtime/tests/empty_lists.rs`
- `rust/litedbmodel_runtime/tests/large_floats_sqlite.rs`
- `rust/litedbmodel_runtime/tests/large_volume.rs`
- `rust/litedbmodel_runtime/tests/large_volume_sqlite.rs`
- `rust/litedbmodel_runtime/tests/mysql_numbers.rs`
- `rust/litedbmodel_runtime/tests/text_keys.rs`
- `test/integration/ArrayColumns.test.ts`
- `test/integration/BatchSameAsAlone.test.ts`
- `test/integration/BatchValues.test.ts`
- `test/integration/BytesRelation.test.ts`
- `test/integration/BytesWritten.test.ts`
- `test/integration/DatetimeTimezone.test.ts`
- `test/integration/DecimalKeys.test.ts`
- `test/integration/EmitterEndToEnd.test.ts`
- `test/integration/EmptyLists.test.ts`
- `test/integration/InnerNames.test.ts`
- `test/integration/JoinedColumns.test.ts`
- `test/integration/LargeVolume.test.ts`
- `test/integration/ListLimit.test.ts`
- `test/integration/Lists.test.ts`
- `test/integration/ListsInOr.test.ts`
- `test/integration/LostValues.test.ts`
- `test/integration/MysqlBatchNumbers.test.ts`
- `test/integration/MysqlListOfTimes.test.ts`
- `test/integration/MysqlListsAsOne.test.ts`
- `test/integration/MysqlNumbers.test.ts`
- `test/integration/MysqlTupleList.test.ts`
- `test/integration/MysqlUnknownColumn.test.ts`
- `test/integration/NamedLists.test.ts`
- `test/integration/PgValues.test.ts`
- `test/integration/QueryModelKeys.test.ts`
- `test/integration/RelationKeys.test.ts`
- `test/integration/ScpDialect.test.ts`
- `test/integration/TextKeys.test.ts`
- `test/integration/ValueKeys.test.ts`
- `test/integration/ValuesOneByOne.test.ts`
- `test/parity/v2-scp-parity.test.ts`
- `test/scp/conformance-subquery-types.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/scp/decorator-adapter.test.ts`
- `test/scp/json-array-parity.test.ts`
- `test/scp/json-array-parity.test.ts` — [sqlite] IN-list (cross-type/bigint/decimal/empty): JSON-form == v1-form rows
- `test/scp/json-array-parity.test.ts` — [mysql] IN-list (cross-type/bigint/decimal/empty): JSON-form == v1-form rows
- `test/scp/leaves.test.ts`
- `test/scp/lower.test.ts`
- `test/scp/makesql-golden.test.ts`
- `test/unit/LiteralHelperEncoding.test.ts`
- `test/unit/UuidCast.test.ts`
- `test/unit/ValueLists.test.ts`

From `test/scp/json-array-parity.test.ts`:

```ts
it('[SQL-2] [sqlite] IN-list (cross-type/bigint/decimal/empty): JSON-form == v1-form rows', () => {
  const db = sqliteDb();
  db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, code TEXT, big INTEGER, price REAL)');
  const ins = db.prepare('INSERT INTO t VALUES (?,?,?,?)');
  for (const r of inSeed) ins.run(r.id, r.code, r.big, r.price);
  for (const { label, col, values } of inCases) {
    const v1 = v1InList(col, values);
    const v1Rows = db.prepare(`SELECT id FROM t WHERE ${v1.sql} ORDER BY id`).all(...(v1.params as never[]));
    const j = jsonInList(col, values, 'sqlite');
    const jsonRows = db.prepare(`SELECT id FROM t WHERE ${j.sql} ORDER BY id`).all(...(j.params as never[]));
    expect(jsonRows, `sqlite IN-list parity: ${label}`).toEqual(v1Rows);
    // Exactly ONE param, whatever the number of values; none for an empty list.
    expect(j.params).toHaveLength(values.length === 0 ? 0 : 1);
  }
  db.close();
});
```

## SQL-3 — Routing of DBModel.execute

`DBModel.execute` sends a statement to the reader only when it certainly only reads: it starts with `select`, `show`, `pragma`, `values` or `table` and has no `RETURNING`, or it starts with `with` or `explain` and names no `insert`, `update`, `delete` or `merge`; a row lock or `INTO` anywhere makes it a write. A write goes to the writer. It is the form of the text that tells: a `SELECT` of a function that writes, and `SELECT 1; DELETE …`, go to the reader, and write there when that database can be written. After a connection error no statement is sent again outside a transaction, but a read that also calls no function and is a single statement: in TypeScript, and in Rust as TX-16 says. In TypeScript a comment in it does not keep it from being sent again, except a comment the server runs (`/*!`) and, in a statement with a `(`, one whose text alone does not tell where it ends.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- SQL-3-01: After a connection error outside a transaction, only the reads named above are sent again; every other statement is sent once and its failure is thrown.
- SQL-3-02: Reads, writes and uncertain statements reach the connection the specification gives.

Verified by:

- `python/tests/test_middleware.py`
- `rust/litedbmodel_runtime/src/middleware.rs`
- `test/unit/RawExecuteRouting.test.ts` — sends %s to the writer once, never to the reader, and does not re-send it
- `test/unit/RawExecuteRouting.test.ts` — sends %s to the reader and re-sends it once on a probed connection after a connection error
- `test/unit/RawExecuteRouting.test.ts` — sends %s to the reader once and does not re-send it
- `test/unit/RawExecuteRouting.test.ts` — sends %s to the writer, never to the reader
- `test/unit/RawExecuteRouting.test.ts` — sends %s to the reader
- `test/unit/SqliteTransactions.test.ts`
- `go/litedbmodel_runtime/middleware_test.go`
- `php/tests/MiddlewareTest.php`
- `rust/litedbmodel_runtime/tests/lost_connection.rs`
- `test/integration/ConnectionErrorRetry.test.ts`
- `test/unit/RawExecuteRouting.test.ts`
- `test/integration/ConcurrentRequests.test.ts`
- `test/scp/leaves.test.ts`

From `test/unit/RawExecuteRouting.test.ts`:

```ts
it.each(writes)('[SQL-3] sends %s to the writer once, never to the reader, and does not re-send it', async (sql) => {
  const { RawModel, reader, writer } = makeModel();
  const keys = MYSQL_KEYS.get(sql);
  await expect(keys === undefined ? RawModel.execute(sql) : RawModel._execute(sql, [], keys)).rejects.toThrow('Connection terminated unexpectedly');
  expect(reader).not.toHaveBeenCalled();
  expect(writer).toHaveBeenCalledTimes(1);
});

it.each(READS)('[SQL-3] sends %s to the reader and re-sends it once on a probed connection after a connection error', async (sql) => {
  const { RawModel, reader, writer } = makeModel();
  await RawModel.execute(sql);
  expect(sentSql(reader).map((s) => s.replace(/\$\d+/g, '?'))).toEqual([sql, 'SELECT 1', sql]);
  expect(writer).not.toHaveBeenCalled();
});

it.each([...FUNCTION_READS, ...UNCERTAIN_READS])('[SQL-3] sends %s to the reader once and does not re-send it', async (sql) => {
  const { RawModel, reader, writer } = makeModel();
  await expect(RawModel.execute(sql)).rejects.toThrow('Connection terminated unexpectedly');
  expect(reader).toHaveBeenCalledTimes(1);
  expect(writer).not.toHaveBeenCalled();
});
```

## SQL-4 — A statement that failed runs again

A statement that failed can be run again with the next values; a prepared statement that failed is closed before it is used again.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `go/litedbmodel_runtime/leaf_transport_db_test.go`
- `php/tests/RequestRequirementsLiveTest.php`
- `php/tests/SqlFailureTest.php`
- `php/tests/UserConnectionLiveTest.php`
- `python/tests/test_request_requirements.py`
- `python/tests/test_sqlite_connection.py`
- `rust/litedbmodel_runtime/src/middleware.rs`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/integration/PgStatements.test.ts`
- `test/integration/RequestRequirements.test.ts`
- `test/integration/Sqlite.test.ts`

## TX-1 — No re-run after an uncertain COMMIT

`transaction()` does not run its function again when COMMIT fails with a connection error, because the server may have committed. It runs it again after a serialization failure or a deadlock, at COMMIT too, and after a connection error inside the function. When a hook of a middleware throws after the COMMIT succeeded, `transaction()` fails with that error and never runs its function again, whatever the error is: the writes are saved.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `go/litedbmodel_runtime/connection_routing_livedb_test.go`
- `go/litedbmodel_runtime/connection_routing_test.go`
- `go/litedbmodel_runtime/function_leaves_livedb_test.go`
- `go/litedbmodel_runtime/tx_boundary_test.go`
- `php/tests/ConnRetryLiveTest.php`
- `php/tests/FunctionLeavesTest.php`
- `php/tests/RequestRequirementsLiveTest.php`
- `php/tests/TxBoundaryLiveTest.php`
- `php/tests/TxBoundaryTest.php`
- `python/tests/test_conn_retry_livedb.py`
- `python/tests/test_connection_routing.py`
- `python/tests/test_function_leaves.py`
- `python/tests/test_request_requirements.py`
- `python/tests/test_transaction_boundary.py`
- `python/tests/test_tx_options.py`
- `rust/litedbmodel_runtime/src/exec_context.rs`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/integration/PgValues.test.ts`
- `test/integration/RequestRequirements.test.ts`
- `test/integration/TxCompleteness.test.ts`
- `test/scp/tx-completeness.test.ts`
- `test/unit/ScpTransactionSafety.test.ts`
- `test/unit/ScpTransactionSafety.test.ts` — does not re-run func when COMMIT fails with a connection error
- `test/unit/ScpTransactionSafety.test.ts` — still re-runs func when COMMIT fails with a serialization failure
- `test/unit/TransactionSafety.test.ts`
- `test/unit/TransactionSafety.test.ts` — does not re-run func when COMMIT fails with a connection error
- `test/unit/TransactionSafety.test.ts` — still re-runs func when COMMIT fails with a serialization failure

From `test/unit/ScpTransactionSafety.test.ts`:

```ts
it('[TX-1] does not re-run func when COMMIT fails with a connection error', async () => {
  const commitError = makeError('Connection terminated unexpectedly');
  const fake = makeFakePool((sql) => { if (sql === 'COMMIT') throw commitError; });
  const { ScpModel } = makeModel(fake.pool);
  const func = vi.fn(async () => 'done');

  await expect(ScpModel.transaction(func, { retryDuration: 1 })).rejects.toBe(commitError);
  expect(fake.acquired()).toBe(1); // the SCP pool served it (v1 handler would have thrown)
  expect(func).toHaveBeenCalledTimes(1);
  expect(fake.releases).toEqual([true]);
});

it('[TX-1] still re-runs func when COMMIT fails with a serialization failure', async () => {
  let commits = 0;
  const fake = makeFakePool((sql) => {
    if (sql === 'COMMIT' && ++commits === 1) throw Object.assign(new Error('could not serialize access'), { code: '40001' });
  });
  const { ScpModel } = makeModel(fake.pool);
  const func = vi.fn(async () => 'ok');

  await expect(ScpModel.transaction(func, { retryDuration: 1 })).resolves.toBe('ok');
  expect(fake.acquired()).toBe(1); // the ROLLBACK went through: the retry runs on the request's same connection
  expect(func).toHaveBeenCalledTimes(2);
});
```

## TX-2 — Unfinished queries at the end of a transaction

When a query started in a transaction has not finished as its function settles, the transaction is rolled back without a COMMIT and fails; the cause of the failure is the function's own error if it threw. It is not retried. In PHP a statement has ended before the function goes on, and in Rust the function cannot give its context to work that outlives it, so that such a query cannot be written; that is shown, not assumed.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- TX-2-01: Such statements fail with `TransactionClosedError`.

Verified by:

- `go/litedbmodel_runtime/tx_boundary_test.go`
- `python/tests/test_transaction_boundary.py`
- `test/unit/ScpTransactionSafety.test.ts` — fails with TransactionClosedError, sends no COMMIT, and sends ROLLBACK after the query finished
- `test/unit/TransactionSafety.test.ts` — fails with TransactionClosedError, sends no COMMIT, and sends ROLLBACK after the query finished
- `test/unit/ScpTransactionSafety.test.ts`
- `test/unit/TransactionSafety.test.ts`

From `test/unit/ScpTransactionSafety.test.ts`:

```ts
it('[TX-2] fails with TransactionClosedError, sends no COMMIT, and sends ROLLBACK after the query finished', async () => {
  const fake = makeSlowPool();
  const ctx = new PooledAsyncContext(fake.pool);
  const body = vi.fn(async (txCtx: AsyncExecutionContext) => {
    await executeAsync(txCtx, 'INSERT awaited', []);
    void executeAsync(txCtx, 'SELECT slow', []); // started, not awaited, still running when the body returns
    return 'done';
  });

  const settled = withTransactionAsync(ctx, body, { retryDuration: 1 }).then(() => undefined, (e: unknown) => e);
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(fake.log).not.toContain('ROLLBACK'); // waits for the unfinished query
  fake.finishSlow();

  const error = await settled;
  expect(error).toBeInstanceOf(TransactionClosedError);
  expect((error as Error).message).toBe(unfinishedMessage);
  expect(fake.log).toEqual(['BEGIN', 'INSERT awaited', 'SELECT slow', 'SELECT slow finished', 'ROLLBACK']);
  expect(fake.log).not.toContain('COMMIT');
  expect(body).toHaveBeenCalledTimes(1); // not retried
  expect(fake.acquired()).toBe(1);
  expect(fake.releases).toEqual([true]);
});
```

## TX-2-1 — The message of an unfinished query

The `TransactionClosedError` of an unfinished query says: "A query started inside the transaction had not finished when the transaction function settled. Await every query started inside DBModel.transaction() before returning." A nested `transaction()` uses the outer connection and is judged when the outer function settles.

Applies to: ts, go, python · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/tx_boundary_test.go`
- `python/tests/test_transaction_boundary.py`
- `test/unit/ScpTransactionSafety.test.ts`
- `test/unit/TransactionSafety.test.ts`

## TX-3 — Queries after a transaction settled

A query issued on the transaction after its function has settled fails and is not sent to the database. In Rust the context does not outlive the function, and such a query does not compile.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/tx_boundary_test.go`
- `php/tests/EndedTransactionTest.php`
- `python/tests/test_transaction_boundary.py`
- `test/unit/ScpTransactionSafety.test.ts`
- `test/unit/ScpTransactionSafety.test.ts` — getCurrentConnection().query leaked from the transaction is rejected after func settled and not sent (#331)
- `test/unit/ScpTransactionSafety.test.ts` — rejects an un-awaited DBModel.execute started in func once func has settled, without sending it
- `test/unit/ScpTransactionSafety.test.ts` — rejects a query started in the body once the body rejected and ROLLBACK was sent
- `test/unit/TransactionSafety.test.ts`
- `test/unit/TransactionSafety.test.ts` — rejects queries through the transaction connection after func has settled
- `test/unit/TransactionSafety.test.ts` — rejects an un-awaited query started in func once func has rejected and ROLLBACK was sent

From `test/unit/ScpTransactionSafety.test.ts`:

```ts
it('[TX-3] getCurrentConnection().query leaked from the transaction is rejected after func settled and not sent (#331)', async () => {
  const fake = makeFakePool();
  const { ScpModel } = makeModel(fake.pool);

  let leaked: ReturnType<typeof ScpModel.getCurrentConnection>;
  await ScpModel.transaction(async () => {
    leaked = ScpModel.getCurrentConnection();
  });
  await expect(leaked!.query('SELECT late')).rejects.toBeInstanceOf(TransactionClosedError);
  expect(fake.log).toEqual(['BEGIN', 'COMMIT']);
});
```

## TX-3-1 — A late query does not stop the process

In TypeScript, Go and Python, the `TransactionClosedError` of a late query says: "Query issued after the transaction function settled. Await every query started inside DBModel.transaction() before returning." In every language BEGIN, COMMIT and ROLLBACK go to the connection the transaction holds, not through the one the function sees. In TypeScript the rejected promise is already handled, so a missing `await` does not raise an unhandled rejection, and the failure is written once to the `error` of the logger; Go returns the error and Python raises it, to the caller.

Applies to: ts, go, python · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/tx_boundary_test.go`
- `python/tests/test_transaction_boundary.py`
- `test/unit/ScpTransactionSafety.test.ts`
- `test/unit/TransactionSafety.test.ts`

## TX-4 — A connection that breaks in a transaction, or on its BEGIN

When BEGIN fails with a connection error, the connection is discarded and the transaction begins on another one, once, whatever `retryOnError` says: nothing of it has run, so it is no retry, is not counted as one and does not wait. It is not done for a connection the application gave (TX-7). When BEGIN fails otherwise, the connection is discarded and the transaction fails. A transaction whose BEGIN has passed is not moved: when its connection breaks, every later statement of it fails, also when its function goes on, and none is sent on another connection; whether its function runs again is for `retryOnError` to say.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- TX-4-01: The pool receives the connection with its error and does not hand it out again.

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `go/litedbmodel_runtime/mysql_delete_returning_connection_test.go`
- `go/litedbmodel_runtime/tx_boundary_test.go`
- `go/litedbmodel_runtime/tx_control_middleware_test.go`
- `php/tests/AbandonedConnectionTest.php`
- `php/tests/RequestRequirementsLiveTest.php`
- `php/tests/TransactionControlMiddlewareLiveTest.php`
- `python/tests/test_request_requirements.py`
- `python/tests/test_transaction_control_middleware.py`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `rust/litedbmodel_runtime/tests/tx_control_middleware.rs`
- `rust/litedbmodel_runtime/tests/tx_control_middleware_sqlite.rs`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/integration/RequestRequirements.test.ts`
- `test/integration/TransactionControlHooks.test.ts`
- `test/unit/MysqlDeleteReturningConnection.test.ts`
- `test/unit/RequestConnections.test.ts` — drops the request\'s connection after a failed BEGIN; the next statement takes a new one
- `test/unit/ScpTransactionSafety.test.ts` — releases (destroys) the connection when BEGIN fails
- `go/litedbmodel_runtime/connection_routing_test.go`
- `php/tests/ConnectionRoutingTest.php`
- `python/tests/test_transaction_boundary.py`
- `test/unit/RequestConnections.test.ts`
- `test/unit/ScpTransactionSafety.test.ts`

From `test/unit/ScpTransactionSafety.test.ts`:

```ts
it('[TX-4] releases (destroys) the connection when BEGIN fails', async () => {
  const beginError = new Error('BEGIN failed');
  const fake = makeFakePool((sql) => { if (sql === 'BEGIN') throw beginError; });
  const ctx = new PooledAsyncContext(fake.pool);
  const body = vi.fn(async () => 'never');

  await expect(withTransactionAsync(ctx, body, { retryOnError: false })).rejects.toBe(beginError);
  expect(body).not.toHaveBeenCalled();
  expect(fake.releases).toEqual([true]);
});
```

## TX-5 — Errors of a leased PostgreSQL connection

A leased PostgreSQL connection that emits an error does not crash the process; it is discarded when it is released.

Applies to: ts, go, python, rust · postgresql

Verified by:

- `go/litedbmodel_runtime/conn_retry_livedb_test.go`
- `go/litedbmodel_runtime/mysql_delete_returning_connection_test.go`
- `python/tests/test_transaction_boundary.py`
- `rust/litedbmodel_runtime/tests/conn_retry.rs`
- `test/unit/ScpTransactionSafety.test.ts`
- `test/unit/ScpTransactionSafety.test.ts` — does not crash on client "error" while leased and destroys the connection on release
- `test/unit/TransactionSafety.test.ts`
- `test/unit/TransactionSafety.test.ts` — does not crash on client "error" while leased and destroys the connection on release

From `test/unit/ScpTransactionSafety.test.ts`:

```ts
it('[TX-5] does not crash on client "error" while leased and destroys the connection on release', async () => {
  const { client, pool } = leasedClient();
  const conn = await pool.acquire();

  const error = makeError('Connection terminated unexpectedly');
  expect(() => client.emit('error', error)).not.toThrow();

  await pool.release(conn);
  expect(client.release).toHaveBeenCalledWith(error);
});
```

## TX-5-1 — Errors of idle PostgreSQL connections

An error emitted by an idle connection of a PostgreSQL pool does not crash the process either.

Applies to: ts, go, python, php, rust · postgresql

Verified by:

- `test/unit/ScpTransactionSafety.test.ts`

## TX-6 — The statement timeout

`queryTimeout` (seconds) is a limit on each statement. PostgreSQL and MySQL stop a statement over it; what SQLite does is TX-6-1. Where the library stops a statement of SQLite, the wait for a lock is part of its time, transaction control and the setup of a connection have no limit, and the connection is kept and used again. Neither a statement stopped for it nor a wait for a lock over it (SQLite's busy failure) is tried again by `transaction()`; the busy failure is retryable, and the application runs it again. In TypeScript, `DBModel` gives PostgreSQL a default of 30 seconds when it is unset or zero, which SQLite does not get, and MySQL applies it only when set; in Go, Python, PHP and Rust an unset or zero value sets no timeout. In `writerConfig` an unset or zero value is the one of the main configuration, in every language.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- TX-6-01: The limit reaches the server as its statement timeout.

Verified by:

- `go/litedbmodel_runtime/connection_routing_livedb_test.go`
- `python/tests/test_connection_routing.py`
- `python/tests/test_connection_routing_livedb.py`
- `rust/litedbmodel_runtime/tests/connection_routing.rs`
- `test/unit/ScpTransactionSafety.test.ts` — pg: DBConfig.queryTimeout (seconds) reaches the pg Pool as statement_timeout (ms); no per-statement SET/RESET
- `test/unit/ScpTransactionSafety.test.ts` — pg: unspecified (and 0) queryTimeout is 30 seconds like the v1 driver
- `test/unit/ScpTransactionSafety.test.ts` — mysql via DBModel: unspecified/0 queryTimeout sends no max_execution_time; an explicit value is applied
- `test/unit/TransactionSafety.test.ts` — passes the query timeout as statement_timeout to the pg Pool
- `php/tests/ConnectionRoutingLiveTest.php`
- `test/integration/ConnectionRouting.test.ts`
- `test/unit/ScpTransactionSafety.test.ts`
- `test/unit/TransactionSafety.test.ts`

From `test/unit/ScpTransactionSafety.test.ts`:

```ts
it('[TX-6] pg: DBConfig.queryTimeout (seconds) reaches the pg Pool as statement_timeout (ms); no per-statement SET/RESET', async () => {
  const { poolStatementTimeout, sent } = await viaDbModelPg({ queryTimeout: 7 });
  expect(poolStatementTimeout).toBe(7000);
  expect(sent.filter((s) => /statement_timeout/.test(s))).toEqual([]);
});

it('[TX-6] pg: unspecified (and 0) queryTimeout is 30 seconds like the v1 driver', async () => {
  expect((await viaDbModelPg({})).poolStatementTimeout).toBe(30000);
  expect((await viaDbModelPg({ queryTimeout: 0 })).poolStatementTimeout).toBe(30000);
});

it('[TX-6] mysql via DBModel: unspecified/0 queryTimeout sends no max_execution_time; an explicit value is applied', async () => {
  expect(await viaDbModelMysql({})).toEqual([]);
  expect(await viaDbModelMysql({ queryTimeout: 0 })).toEqual([]);
  expect(await viaDbModelMysql({ queryTimeout: 7 })).toEqual(['SET SESSION max_execution_time = 7000']);
});
```

## TX-6-1 — The statement timeout on SQLite

SQLite has no server that ends a statement, so the time is kept by the driver of each language, as far as it lets a running statement be stopped. Python and Rust interrupt the statement when the time is over; it fails, and the connection is used again. In Go the driver interrupts a statement until it has given its first row, and the time is checked between two rows: the search for one later row runs to its end. The drivers of TypeScript and PHP have no way to stop a running statement: it runs to its end, and a `queryTimeout` that is set for SQLite gives one warning when it is set, since a setting without effect is not to be left unsaid. In TypeScript the time is not checked between rows either: a statement that sorts, aggregates or writes takes its time before the first of them.

Applies to: ts, go, python, php, rust · sqlite

Verified by:

- `go/litedbmodel_runtime/sqlite_conn_test.go`

## TX-7 — A transaction on a given connection

A transaction given a connection (`TransactionOptions.connection`) runs BEGIN, its statements and COMMIT or ROLLBACK on it and does not release it. A connection error on it is not retried; a deadlock is retried on the same connection.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/given_connection_test.go`
- `php/tests/GivenConnectionTest.php`
- `python/tests/test_given_connection.py`
- `rust/litedbmodel_runtime/tests/given_connection.rs`
- `test/integration/Postgres.test.ts`
- `test/integration/RequestRequirements.test.ts`
- `test/unit/AcquiredConnection.test.ts`
- `test/unit/AcquiredConnection.test.ts` — runs BEGIN, the statement and COMMIT on the given connection without taking a new one, and does not release it
- `test/unit/AcquiredConnection.test.ts` — does not release the given connection after ROLLBACK either
- `test/unit/AcquiredConnection.test.ts` — does not retry a connection error in the body on a given connection
- `test/unit/AcquiredConnection.test.ts` — does not retry a connection error at COMMIT on a given connection
- `test/unit/RequestConnections.test.ts`

From `test/unit/AcquiredConnection.test.ts`:

```ts
it('[TX-7] runs BEGIN, the statement and COMMIT on the given connection without taking a new one, and does not release it', async () => {
  const h = make();
  const conn = await h.Model.acquireConnection();
  expect(h.taken()).toBe(1);

  await h.Model.transaction(async () => {
    await h.Model.getCurrentConnection()!.query('SELECT 1');
  }, { connection: conn });

  expect(h.log).toEqual(['BEGIN', 'SELECT 1', 'COMMIT']);
  expect(h.taken()).toBe(v1 ? 2 : 1);
  expect(h.released).toEqual(v1 ? [false, false] : []);

  conn.release();
  expect(h.released).toEqual(v1 ? [false, false] : []);
});
```

## TX-7-1 — A given connection inside an enclosing transaction

Inside an enclosing transaction of the same base, the `connection` given must be the connection of the enclosing transaction, which the inner one then joins; any other connection is an error.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/given_connection_test.go`
- `php/tests/GivenConnectionTest.php`
- `python/tests/test_given_connection.py`
- `rust/litedbmodel_runtime/tests/given_connection.rs`
- `test/unit/AcquiredConnection.test.ts`

## TX-7-2 — Releasing an acquired connection

`DBModel.acquireConnection()` returns a writer connection; its `release()` takes effect once however often it is called, and `release(error)` discards the connection instead of pooling it. In a request scope it is the connection of the request: `release()` leaves it to the request, which gives it back when it ends, and after `release(error)` the later statements of the request run on another connection. Nested transactions of another `createDBBase()` base do not join each other's connection.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/given_connection_test.go`
- `php/tests/GivenConnectionTest.php`
- `python/tests/test_given_connection.py`
- `rust/litedbmodel_runtime/tests/given_connection.rs`
- `test/integration/AcquiredConnectionDestroy.test.ts`
- `test/unit/AcquiredConnection.test.ts`
- `test/unit/EslintTransactionConnection.test.ts`

## TX-7-3 — A given connection of another database

A `transaction()` given a connection acquired from another database than its own fails before a statement is sent, and its function is not run. The database of a connection is the base class it was acquired from, `DBModel` or one that `createDBBase()` returned, and a model has that of its base: two bases are two databases, also when they are configured with the same host and name.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/given_connection_test.go`
- `php/tests/GivenConnectionTest.php`
- `python/tests/test_given_connection.py`
- `rust/litedbmodel_runtime/tests/given_connection.rs`
- `test/integration/RequestRequirements.test.ts`

## TX-8 — Re-sending after a connection error

A write is not sent again after a connection error, in any language. In TypeScript, outside a transaction, a statement that certainly only reads is sent once more on a connection that has passed `SELECT 1`; a SELECT that calls a function, a SELECT with a row lock or `INTO`, and a write are not. A read routed to the writer is re-sent the same way. PHP, and Rust on MySQL, send such a read again only where it is the first statement on a connection a request takes (TX-16); there one whose only functions are `COUNT`, `ROW_NUMBER` and those the library reads a list with is sent again too. Go and Python send no statement again outside a transaction.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `go/litedbmodel_runtime/middleware_test.go`
- `go/litedbmodel_runtime/tx_boundary_test.go`
- `php/tests/AbandonedConnectionTest.php`
- `php/tests/BrokenConnectionsLiveTest.php`
- `php/tests/MiddlewareTest.php`
- `php/tests/RequestRequirementsLiveTest.php`
- `php/tests/TxBoundaryTest.php`
- `python/tests/test_middleware.py`
- `python/tests/test_request_requirements.py`
- `python/tests/test_transaction_boundary.py`
- `rust/litedbmodel_runtime/src/middleware.rs`
- `rust/litedbmodel_runtime/tests/lost_connection.rs`
- `rust/livedb_runner/tests/broken_connections.rs`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/integration/ConnectionErrorRetry.test.ts`
- `test/integration/RequestRequirements.test.ts`
- `test/unit/ConnectionRetry.test.ts`
- `test/unit/ConnectionRetry.test.ts` — does not re-send a write after a connection error in executeWrite()
- `test/unit/RequestConnections.test.ts`
- `test/unit/TransactionSafety.test.ts`
- `test/unit/TransactionSafety.test.ts` — postgres: throws the connection error after one attempt (a read is still retried)
- `test/unit/TransactionSafety.test.ts` — mysql: throws the connection error after one attempt (a read is still retried)

From `test/unit/TransactionSafety.test.ts`:

```ts
it('[TX-8] postgres: throws the connection error after one attempt (a read is still retried)', async () => {
  const driver = new PostgresDriver({
    config: { host: 'tx-safety-write-host', port: 5432, database: 'tx_safety_db', user: 'test', password: 'test' },
    logger: silentLogger,
  });
  const error = makeError('Connection terminated unexpectedly');
  const query = vi.fn().mockRejectedValueOnce(error).mockResolvedValue({ rows: [], rowCount: 0 });
  (driver as unknown as { pool: unknown }).pool = fakePgPool(query);

  await expect(driver.executeWrite('INSERT INTO t (a) VALUES ($1)', [1])).rejects.toBe(error);
  expect(query).toHaveBeenCalledTimes(1);

  query.mockClear();
  query.mockRejectedValueOnce(error);
  await driver.execute('SELECT 1');
  expect(sentSql(query)).toEqual(['SELECT 1', 'SELECT 1', 'SELECT 1']); // the read, the probe, the re-send
});
```

## TX-8-1 — A backend ended by the server is a connection error

A PostgreSQL backend ended by the server (SQLSTATE `57P01`: `pg_terminate_backend`, a shutdown or a failover) is a connection error and is retried as one.

Applies to: ts, go, python, php, rust · postgresql

Verified by:

- `go/litedbmodel_runtime/conn_retry_livedb_test.go`
- `php/tests/ConnRetryLiveTest.php`
- `python/tests/test_conn_retry_livedb.py`
- `rust/litedbmodel_runtime/tests/conn_retry.rs`
- `test/integration/ConnectionErrorRetry.test.ts`
- `test/scp/tx-completeness.test.ts`
- `test/unit/ConnectionRetry.test.ts`

## TX-8-2 — A PDO given by the application

A `\PDO` the application gave is not replaced after a connection error; the read fails, and a new one must be opened.

Applies to: php · postgresql, mysql, sqlite

Verified by:

- `php/tests/TxBoundaryTest.php`

## TX-9 — Writes outside a transaction

`create`, `createMany`, `update`, `updateMany` and `delete` outside a transaction fail before any statement is sent.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- TX-9-01: A write outside a transaction fails and sends no statement.

Verified by:

- `go/litedbmodel_runtime/leaf_transport_db_test.go`
- `go/litedbmodel_runtime/nested_databases_test.go`
- `php/tests/NestedDatabasesTest.php`
- `php/tests/TxBoundaryTest.php`
- `python/tests/test_exec_context.py`
- `python/tests/test_nested_databases.py`
- `python/tests/test_transaction_boundary.py`
- `python/tests/test_tx_options.py`
- `rust/litedbmodel_runtime/src/exec_context.rs`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `rust/litedbmodel_runtime/src/tx_options.rs`
- `rust/litedbmodel_runtime/tests/examples.rs`
- `rust/litedbmodel_runtime/tests/nested_databases.rs`
- `rust/litedbmodel_runtime/tests/tx_isolation.rs`
- `test/scp/tx-completeness.test.ts`
- `go/conformance/livedb/requirements_test.go`
- `go/litedbmodel_runtime/tx_boundary_livedb_test.go`
- `go/litedbmodel_runtime/tx_boundary_test.go`
- `php/tests/DynamicWhereTest.php`
- `php/tests/RequestRequirementsLiveTest.php`
- `php/tests/TxBoundaryLiveTest.php`
- `python/tests/test_dynamic_where.py`
- `python/tests/test_middleware.py`
- `python/tests/test_request_requirements.py`
- `python/tests/test_tx_boundary_livedb.py`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/integration/MultiDB.test.ts`
- `test/integration/RequestRequirements.test.ts`
- `test/integration/TxBoundary.test.ts`
- `test/scp/leaves.test.ts`

## TX-9-1 — Raw SQL outside a transaction

The refusal of writes outside a transaction applies to the model and generated writes only: `DBModel.execute` and the raw SQL functions of the other languages are not refused outside a transaction; a statement that certainly only reads goes to the reader and every other statement, DDL and maintenance included, to the writer, after which the request reads from the writer.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `go/litedbmodel_runtime/connection_routing_test.go`
- `go/litedbmodel_runtime/middleware_test.go`
- `go/litedbmodel_runtime/statement_leaves_test.go`
- `php/tests/ConnectionRoutingTest.php`
- `php/tests/MiddlewareTest.php`
- `php/tests/RequestRequirementsLiveTest.php`
- `php/tests/StatementLeavesTest.php`
- `python/tests/test_connection_routing.py`
- `python/tests/test_middleware.py`
- `python/tests/test_middleware_livedb.py`
- `python/tests/test_request_requirements.py`
- `python/tests/test_sqlite_connection.py`
- `python/tests/test_statement_leaves.py`
- `rust/litedbmodel_runtime/src/middleware.rs`
- `rust/litedbmodel_runtime/tests/connection_routing.rs`
- `rust/litedbmodel_runtime/tests/livedb_middleware.rs`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/integration/RequestRequirements.test.ts`
- `test/scp/leaves.test.ts`
- `test/unit/RequestConnections.test.ts`
- `test/unit/RequestConnections.test.ts` — a read after a raw write outside a transaction goes to the writer

## TX-10 — Transaction options

`retryOnError` runs the function again after a retryable failure; `retryLimit` is the number of attempts, the first one included, and `retryDuration` the base of the wait in milliseconds, attempt k waiting `retryDuration * 2^(k-1)`; `rollbackOnly` rolls the transaction back after the function returns. A `transaction()` inside a transaction of the same base joins it. `DBModel.inTransaction()`, in the case of each language, tells whether the caller is in a transaction. In PHP, a transaction that ends while a `Fiber` is suspended inside it is rolled back instead of committed, and fails with `ConcurrentFiberError`, as the statements of that `Fiber` do after it goes on (REQ-2).

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- TX-10-01: Each option changes the transaction as declared.
- TX-10-02: A caller is told that it is in a transaction inside its function, and that it is not outside.
- TX-10-03: A `transaction()` where the application has begun a transaction itself fails without running its function, and what that transaction wrote can still be committed.

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `go/litedbmodel_runtime/exec_context_test.go`
- `go/litedbmodel_runtime/function_leaves_test.go`
- `go/litedbmodel_runtime/in_transaction_test.go`
- `go/litedbmodel_runtime/tx_boundary_test.go`
- `go/litedbmodel_runtime/tx_control_effect_test.go`
- `go/litedbmodel_runtime/tx_control_middleware_test.go`
- `php/tests/AbandonedConnectionTest.php`
- `php/tests/ConcurrentFiberLiveTest.php`
- `php/tests/ExecutionContextSeamTest.php`
- `php/tests/InTransactionTest.php`
- `php/tests/RequestRequirementsLiveTest.php`
- `php/tests/TransactionControlMiddlewareLiveTest.php`
- `python/tests/test_exec_context.py`
- `python/tests/test_function_leaves.py`
- `python/tests/test_in_transaction.py`
- `python/tests/test_request_requirements.py`
- `python/tests/test_transaction_control_middleware.py`
- `python/tests/test_tx_options.py`
- `rust/litedbmodel_runtime/src/exec_context.rs`
- `rust/litedbmodel_runtime/src/leaves.rs`
- `rust/litedbmodel_runtime/src/livedb.rs`
- `rust/litedbmodel_runtime/src/tx_options.rs`
- `rust/litedbmodel_runtime/tests/examples.rs`
- `rust/litedbmodel_runtime/tests/function_leaves.rs`
- `rust/litedbmodel_runtime/tests/in_transaction.rs`
- `rust/litedbmodel_runtime/tests/tx_boundary.rs`
- `rust/litedbmodel_runtime/tests/tx_control_middleware.rs`
- `rust/litedbmodel_runtime/tests/tx_control_middleware_sqlite.rs`
- `rust/litedbmodel_runtime/tests/tx_isolation.rs`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/integration/RequestRequirements.test.ts`
- `test/integration/TransactionControlHooks.test.ts`
- `test/scp/tx-completeness.test.ts`
- `go/litedbmodel_runtime/tx_boundary_livedb_test.go`
- `php/tests/FunctionLeavesTest.php`
- `php/tests/TxBoundaryLiveTest.php`
- `php/tests/TxBoundaryTest.php`
- `python/tests/test_transaction_boundary.py`
- `python/tests/test_tx_boundary_livedb.py`
- `test/integration/FunctionLeaves.test.ts`
- `test/integration/PgValues.test.ts`
- `test/integration/TxCompleteness.test.ts`
- `test/integration/MultiDB.test.ts`
- `go/litedbmodel_runtime/given_connection_test.go`

## TX-10-1 — The isolation level of a transaction

`isolation` of the transaction options of the runtime (`withTransactionAsync` in TypeScript) is READ COMMITTED, REPEATABLE READ or SERIALIZABLE, and is written in the form of the dialect when the transaction begins; on SQLite it is an error. In TypeScript the options of `DBModel.transaction` do not have it; in Go, Python, PHP and Rust `DBModel.transaction` takes the same options as the `TransactionOptions` of the public `transaction`.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/tx_boundary_livedb_test.go`
- `go/litedbmodel_runtime/tx_boundary_test.go`
- `php/tests/ConnectionRoutingLiveTest.php`
- `php/tests/ConnectionRoutingTest.php`
- `php/tests/TxBoundaryLiveTest.php`
- `php/tests/TxBoundaryTest.php`
- `python/tests/test_transaction_boundary.py`
- `python/tests/test_tx_boundary_livedb.py`
- `python/tests/test_tx_options.py`
- `rust/litedbmodel_runtime/src/exec_context.rs`
- `rust/litedbmodel_runtime/src/tx_options.rs`
- `rust/litedbmodel_runtime/tests/tx_isolation.rs`
- `test/integration/TxCompleteness.test.ts`
- `test/scp/tx-completeness.test.ts`

## TX-10-2 — A nested transaction joins the outer one

A `transaction()` called inside a transaction of the same database joins the outer transaction on its connection, in every language, and creates no savepoint; an error of the inner function that the outer function catches leaves the outer transaction to commit or roll back as the outer function settles.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/nested_databases_test.go`
- `go/litedbmodel_runtime/nested_transaction_test.go`
- `go/litedbmodel_runtime/tx_boundary_test.go`
- `php/tests/NestedDatabasesTest.php`
- `php/tests/TxBoundaryLiveTest.php`
- `php/tests/TxBoundaryTest.php`
- `python/tests/test_exec_context.py`
- `python/tests/test_nested_databases.py`
- `python/tests/test_transaction_boundary.py`
- `python/tests/test_tx_boundary_livedb.py`
- `rust/litedbmodel_runtime/src/exec_context.rs`
- `rust/litedbmodel_runtime/tests/nested_databases.rs`
- `rust/litedbmodel_runtime/tests/nested_transaction.rs`
- `rust/litedbmodel_runtime/tests/tx_isolation.rs`
- `test/integration/TxBoundary.test.ts`
- `test/scp/leaves.test.ts`
- `test/scp/tx-completeness.test.ts`

## TX-10-3 — transaction() inside a transaction the application began

Where the application has begun a transaction itself, a `transaction()` fails without running its function, and the transaction of the application stays open as it was: after a BEGIN sent through `execute`, for a `transaction()` of the same request, and on a connection the application acquired (TX-7) or opened itself (CONF-13). On PostgreSQL and MySQL no BEGIN, COMMIT or ROLLBACK is sent, since it would commit that transaction half way; on SQLite the BEGIN is sent and the database refuses it. Whether a transaction is open is known from the statements that ran on the connection, or from its driver; the server is asked on MySQL only, in Go for a connection the application opened, and in Python before the `transaction()` fails. When a request ends, a transaction the application began and left open on a connection of the library is rolled back, but on SQLite in TypeScript, where the requests share one connection and it stays open.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `go/litedbmodel_runtime/given_connection_test.go`
- `php/tests/RequestRequirementsLiveTest.php`
- `php/tests/UserConnectionLiveTest.php`
- `python/tests/test_request_requirements.py`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/integration/RequestRequirements.test.ts`

## TX-10-4 — A transaction its own function ends

After the function of a `transaction()` has sent a COMMIT or a ROLLBACK of its own, a write of that function fails, and a read runs as before. On PostgreSQL a COMMIT of its own after a statement failed, also when the function caught the failure, fails, since the database has rolled the transaction back. In both cases `transaction()` does not run the function again.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `php/tests/RequestRequirementsLiveTest.php`
- `python/tests/test_request_requirements.py`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/integration/RequestRequirements.test.ts`

## TX-11 — Checked connections for a retry

Each connection taken for a retry after a connection error is first sent `SELECT 1`; one that fails it is closed, not pooled, and another is taken, up to `retryLimit` connections. When none passes, the attempt fails with the error of the check. The first attempt, and a retry after a deadlock or a serialization failure, take a connection without the check.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- TX-11-01: A dead connection taken for a retry is closed and another is taken.

Verified by:

- `go/litedbmodel_runtime/given_connection_test.go`
- `php/tests/GivenConnectionTest.php`
- `php/tests/TxBoundaryTest.php`
- `python/tests/test_given_connection.py`
- `rust/litedbmodel_runtime/tests/conn_retry.rs`
- `rust/litedbmodel_runtime/tests/given_connection.rs`
- `test/unit/ConnectionRetry.test.ts`
- `test/unit/RequestConnections.test.ts`
- `test/unit/TransactionSafety.test.ts`
- `go/litedbmodel_runtime/conn_retry_livedb_test.go`
- `php/tests/ConnRetryLiveTest.php`
- `python/tests/test_conn_retry_livedb.py`
- `test/integration/ConnectionErrorRetry.test.ts`
- `test/scp/tx-completeness.test.ts`

## TX-12 — Overlapping transactions on SQLite

On SQLite in TypeScript, transactions that overlap run one after the other on the one connection, and a statement outside them waits until the open transaction ends; a wait longer than `timeout` seconds fails, and a writer whose configuration has no `timeout` takes that of the main one, as in the other languages. In Go, Python and Rust each request scope holds a connection of its own, so a transaction neither takes in nor shows the uncommitted writes of another scope, and a statement waits on a locked database for the `busy_timeout` of its connection (5000 milliseconds in Go unless it is set) before it fails. A database in memory has one connection, for which a later scope waits up to the time limit of taking a connection.

Applies to: ts, go, python, php, rust · sqlite

- TX-12-01: A second transaction waits for the first and a wait beyond the timeout fails.

Verified by:

- `go/litedbmodel_runtime/sqlite_open_test.go`
- `php/tests/SqliteOverlapTest.php`
- `rust/litedbmodel_runtime/src/livedb.rs`
- `test/integration/ConnectionSettings.test.ts`
- `test/unit/SqliteTransactions.test.ts`
- `go/litedbmodel_runtime/connection_settings_sqlite_test.go`
- `python/tests/test_sqlite_overlap.py`
- `rust/litedbmodel_runtime/tests/sqlite_overlap.rs`

## TX-13 — A transaction the database rolled back

When a statement failed and the database has undone the whole transaction, and the function returns without passing the failure on, the transaction fails with the failure of the statement as its cause, and is retried when that failure is retryable. On PostgreSQL the COMMIT that the server answers with a rollback is such a failure; on MySQL and SQLite the statements after the rollback are refused, not sent. A transaction without a failure talks to the database as often as before.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- TX-13-01: A transaction whose function caught a failed statement and returned fails when the database undid it, in every language.

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `go/litedbmodel_runtime/rolled_back_tx_livedb_test.go`
- `go/litedbmodel_runtime/rolled_back_tx_test.go`
- `php/tests/RequestRequirementsLiveTest.php`
- `php/tests/TransactionRolledBackLiveTest.php`
- `python/tests/test_request_requirements.py`
- `python/tests/test_sqlite_query_timeout.py`
- `python/tests/test_transaction_rolled_back.py`
- `rust/litedbmodel_runtime/src/middleware.rs`
- `rust/litedbmodel_runtime/tests/sqlite_query_timeout.rs`
- `rust/litedbmodel_runtime/tests/tx_rolled_back.rs`
- `rust/litedbmodel_runtime/tests/tx_rolled_back_sqlite.rs`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/integration/RequestRequirements.test.ts`
- `test/integration/TransactionRolledBack.test.ts`

## TX-14 — Failure kinds that decide a retry

A failure that carries a number or a code of the database is classified by it, not by its text: `transaction()` runs its function again after a deadlock, a serialization failure and a lock wait of MySQL that timed out, and, as TX-1 says, after a lost connection; a constraint violation, a foreign key violation or any other driver error is not retried. A failure without a number is classified by its message. The kind of a `SqlFailure` of Go, Python, PHP and Rust is the one of that number, `constraint_violation` for a violated constraint, on all three databases; a SQLite busy or locked failure has the kind `retryable`, for the application to run the transaction again: `transaction()` does not. In TypeScript a failure of the driver in a call of `DBModel` is thrown as the error of the driver, in `create` and `createMany` too. A connection that broke is told apart by a function of its own, `isConnectionError` in the case of each language; the kinds stay as they are. A failure of `DBModel.execute` and `DBModel.query` is the exception of the driver in Python and PHP too, and a `SqlFailure` with its kind in Go and Rust.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/conformance/livedb/requirements_test.go`
- `go/litedbmodel_runtime/tx_boundary_test.go`
- `php/tests/RequestRequirementsLiveTest.php`
- `php/tests/SqlFailureTest.php`
- `php/tests/TxBoundaryTest.php`
- `python/tests/test_request_requirements.py`
- `python/tests/test_tx_options.py`
- `rust/litedbmodel_runtime/src/errors.rs`
- `rust/litedbmodel_runtime/src/exec_context.rs`
- `rust/litedbmodel_runtime/src/tx_options.rs`
- `rust/litedbmodel_runtime/tests/function_leaves.rs`
- `rust/litedbmodel_runtime/tests/middleware_off.rs`
- `rust/livedb_runner/tests/request_requirements.rs`
- `test/scp/tx-completeness.test.ts`

## TX-15 — The end of a transaction function

When the function of `transaction()` returns, the transaction commits (unless `rollbackOnly`); when it throws, or in Rust panics, the transaction is rolled back, not committed, and the error of the function is raised again as it is, not wrapped; so is an exception that arrives just after BEGIN, before the function runs. The connection of the transaction is released exactly once on every path, also when the COMMIT or the ROLLBACK itself fails, and a connection not proven clean is discarded instead of returning to the pool with a transaction open.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `go/litedbmodel_runtime/connection_routing_test.go`
- `go/litedbmodel_runtime/function_leaves_livedb_test.go`
- `go/litedbmodel_runtime/tx_boundary_test.go`
- `php/tests/ExecutionContextSeamTest.php`
- `python/tests/test_exec_context.py`
- `python/tests/test_transaction_boundary.py`
- `python/tests/test_transaction_rolled_back.py`
- `rust/litedbmodel_runtime/tests/tx_unwind_release.rs`
- `test/integration/FunctionLeaves.test.ts`
- `test/integration/TransactionConnection.test.ts`
- `test/unit/RequestConnections.test.ts`
- `test/unit/ScpTransactionSafety.test.ts`

## TX-16 — A broken connection outside a transaction

A pooled connection on which a statement outside a transaction failed with a connection error or was interrupted is discarded, not returned to the pool; after a SQL error (a constraint violation, a syntax error, a statement timeout) the connection is returned to the pool and used again. A connection that broke while nobody used it is not the one a request runs on: another one takes its place. TypeScript, Go, Python, and Rust on PostgreSQL find it before they use it, and send nothing for that. In PHP a connection is there for the next request only with `keepAlive`: it is a persistent one of PDO, which opens another in the place of a broken one when a request opens it. Between two scopes of one PHP script, and in Rust on MySQL, the driver does not show that the connection broke, so the first statement on a connection that is taken again tells. A `BEGIN`, and a read that can be sent again (TX-8), are sent as they are, and once more on another connection when this one is broken; a read the server was running when an administrator ended its connection runs a second time then. Any other statement is sent once: in PHP it fails when the connection is broken, and in Rust the server is asked before it, which is one round trip, when the connection was not used for a second, or not since another connection of the pool was found broken. A MySQL failure 4031 is one of a broken connection in every language.

Applies to: ts, go, python, php, rust · postgresql, mysql

Verified by:

- `php/tests/AbandonedConnectionTest.php`
- `php/tests/BrokenConnectionsLiveTest.php`
- `python/tests/test_transaction_boundary.py`
- `rust/litedbmodel_runtime/src/middleware.rs`
- `rust/livedb_runner/tests/broken_connections.rs`

## TYPE-1 — Generated types come from the SQL type

The generated type of a column comes from its SQL type, not from its TypeScript type. An unknown SQL type is an error; no default type is assumed.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

Verified by:

- `test/scp/coverage-outtype.test.ts`
- `test/scp/coverage-outtype.test.ts` — an unknown SQL type is a HARD error (no-assume, no-fallback)
- `test/scp/coverage-outtype.test.ts` — unknown SQL type is a HARD error
- `test/scp/decorator-adapter.test.ts`

From `test/scp/coverage-outtype.test.ts`:

```ts
it('[TYPE-1] an unknown SQL type is a HARD error (no-assume, no-fallback)', () => {
  expect(() => sqlTypeToBcScalar('GEOMETRY')).toThrow(/no bc outType mapping/i);
});
```

## WRITE-1 — Column order in a batch write

The values a batch write stores do not depend on the order in which each row lists its columns.

Applies to: ts, go, python, php, rust · postgresql, mysql, sqlite

- WRITE-1-01: Rows listing the same columns in different orders store the same values.

Verified by:

- `test/integration/WaysOfWriting.test.ts`
- `test/unit/BatchWriteColumnOrder.test.ts` — createMany and updateMany write each value into its own column, whatever the order in a row
- `conformance/livedb-run.ts`
- `test/scp/conformance-documented.test.ts`
- `test/scp/conformance-vectors.test.ts`
- `test/unit/BatchWriteColumnOrder.test.ts`

From `test/unit/BatchWriteColumnOrder.test.ts`:

```ts
await DBModel.transaction(() => Item.createMany([
  [[Item.id, 1n], [Item.name, 'a'], [Item.note, 'n1']],
  [[Item.note, 'n2'], [Item.name, 'b'], [Item.id, 2n]],
]));
await DBModel.transaction(() => Item.updateMany([
  [[Item.id, 1n], [Item.name, 'A'], [Item.note, 'N1']],
  [[Item.note, 'N2'], [Item.id, 2n], [Item.name, 'B']],
], { keyColumns: Item.id }));
```
<!--@embedoc:end-->
