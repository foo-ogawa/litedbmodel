# Usage

<!--@embedoc:explanation id="DOC-8"-->
Define a model, configure the database, and run SQL inside a request scope. Writes run inside a transaction. In a web server each HTTP request is a request scope already; in a script or a batch, wrap the work in `Middleware.run`.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-37"-->
Outside a scope SQL fails with `SqlOutsideScopeError`; `transaction()` and `withWriter()` called outside one open a scope of their own. A `transaction()` inside a transaction joins the outer one (there are no savepoints).
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="test/examples/api-quickstart.test.ts" block_start="^// #region quickstart " block_end="^// #endregion$"-->
```ts
import { DBModel, Middleware, model, column } from 'litedbmodel';

@model('users')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
}
const User = UserModel.asModel();

DBModel.setConfig({ driver: 'sqlite', database: ':memory:' });

async function main(): Promise<string[]> {
  return Middleware.run(async () => {
    // Writes run inside a transaction
    await DBModel.transaction(async () => {
      await User.create([[User.name, 'John']]);
      await User.create([[User.name, 'Alice']]);
    });
    const users = await User.find([[User.name, 'Alice']]);
    return users.map((u) => `${u.id}:${u.name}`);
  });
}
```
<!--@embedoc:end-->

## Connecting

<!--@embedoc:explanation id="DOC-9"-->
`DBModel.setConfig(config, options)` takes a `DBConfig` (`driver` is `'postgres'` by default, or `'sqlite'`) and `DBConfigOptions` for the writer and the limits. `createDBBase()` makes a base class with its own connections for another database. A value `writerConfig` does not give is that of `config`, `user`, `password` and the TLS settings included (in Go every field, and in Rust `database`, count as not given at their zero value); give in `writerConfig` what the writer should run at the default. In TypeScript, Go and Rust a request holds one connection of each pool it uses until it ends, so size the pool (`max`) for the number of requests that run at the same time.
The settings of a connection, `charset` and `queryTimeout` among them, are values the application decides: do not pass on a value received from outside.
In Go, open SQLite with `OpenSqlite` (or `SetConfig`): a connection keeps the statements it prepared, and a later request uses them again. With a `*sql.DB` you opened with `sql.Open`, a statement is kept only within one request, from its second run.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-38"-->
See [`DBConfig`](./api/interfaces/DBConfig.md) and [`DBConfigOptions`](./api/interfaces/DBConfigOptions.md).
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-107"-->
A value that `writerConfig` does not give, `user` and `password` among them, is that of the main configuration, in all three
languages. To give the writer a default, write the value; a `queryTimeout` of `0` counts as not given. In Go, a field of
`writerConfig` at its zero value (`nil`, `""` or
`0`) counts as not given, and a pointer to `false` or `0` is a value, that of `QueryTimeout` apart. In Rust, `None` and an
empty `database` count as not
given.
<!--@embedoc:end-->

### PostgreSQL prepared statements

<!--@embedoc:explanation id="DOC-99"-->
TypeScript names a statement on PostgreSQL the second time it runs, so that PostgreSQL keeps it prepared on the connection.
This is so for `DBModel` and for generated code, and SQLite is not concerned.

`preparedStatements: false` turns it off: in the configuration, or as the third argument of a pool you make yourself,
`pgConnectionPool(pool, undefined, { preparedStatements: false })`. Turn it off when one of these is true:

- A pooler between the application and PostgreSQL does not carry prepared statements. PgBouncer in transaction mode needs
  `max_prepared_statements` for that.
- You use Amazon RDS Proxy and want its connections to stay shared: a prepared statement pins a client to one of them.
- Tables are altered while the application runs. The first call of a statement whose result changed can fail with
  `cached plan must not change result type`; the statement is then prepared again.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-113"-->
On PostgreSQL, in every language, restart the process after you change the type of a column while it runs.
In TypeScript, `preparedStatements: false` avoids this too.
<!--@embedoc:end-->

### TLS in the Go and Rust runtimes

<!--@embedoc:explanation id="DOC-40"-->
The TLS of PostgreSQL is set under `postgres.ssl` in the connection config of TypeScript, and of Go
and Rust as `Postgres` / `postgres` (a `PostgresOptions`; its `ssl` is a `PostgresSSL` in Go and a `PostgresSsl` in
Rust).

| TypeScript | Go | Rust |
|---|---|---|
| `ca`, `cert`, `key` (PEM) | `CA`, `Cert`, `Key` (PEM) | `ca`, `cert`, `key` (PEM) |
| `rejectUnauthorized` (default `true`) | `RejectUnauthorized` | `reject_unauthorized` |
| `verifyIdentity` (default `true`) | `VerifyIdentity` | `verify_identity` |

- With `ssl`, the connection is over TLS only, whatever `PGSSLMODE` says, and a server without TLS fails it.
- `postgres.ssl` in a SQLite configuration makes `setConfig` / `createDBBase` fail.
- The certificate and the host it names, a name or an IP address, are checked. Only `false` turns a check off.
- A writer config that does not write `postgres` takes that of the configuration; one that writes it replaces it
  as a whole.
- Without `ca`, the certificate is checked against the certificate authorities of the environment: those of
  Node.js in TypeScript (`NODE_EXTRA_CA_CERTS` adds to them), the system's roots in Go and Rust (Rust reads
  `SSL_CERT_FILE` and `SSL_CERT_DIR` first).
- Rust: a server certificate that is itself marked as a certificate authority (`CA:TRUE`, the default of a
  self-signed `openssl req -x509`) is refused, also when it is the `ca`.

Without `postgres.ssl`, TypeScript follows the defaults of `pg`, including `PGSSLMODE`. Go uses
`PGSSLMODE` and otherwise uses no TLS. Rust uses the connection string's `sslmode`.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-119"-->
A request keeps one connection of each pool it uses until it ends. Set the `max` of a pool to at least the number of
requests served at the same time.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-126"-->
Outside a transaction the form of a statement decides where it goes: a `SELECT` of a function that writes, and a text of two statements that begins with `SELECT`, go to the reader. Where the database of the reader can be written, they write there: run them in `transaction()`.
<!--@embedoc:end-->

## TypeScript configuration

<!--@embedoc:explanation id="DOC-11"-->
Models work with either decorator protocol, standard (TC39, the TypeScript default) or `experimentalDecorators`, and `emitDecoratorMetadata` is not needed: each column states its type with its `@column.*` decorator. A relation is declared as `declare posts: Promise<Post[]>` with legacy decorators, and as `posts!: Promise<Post[]>` with standard ones. The `litedbmodel/eslint-plugin` checks this, and columns of another model in a condition.
<!--@embedoc:end-->

### Types of conditions and values

<!--@embedoc:explanation id="DOC-79"-->
The value of a condition or of a write is checked against the type of its column when the project is compiled, also in a list that
mixes columns: `[[User.id, 'abc']]` and `[User.name, 1]` are errors. A value whose type is known to be right though the compiler
cannot see it takes `as unknown`: `[User.name, value as unknown]`.

When it runs, a column takes the values of the type it is declared with. Any other value fails before the statement is sent, in a
write and in a condition, and is not converted:

| Column | It takes | It is compared by |
|---|---|---|
| `text()` | a text | `=`, a list, `<` and `BETWEEN`, `LIKE` |
| `uuid()`, `date()` | a text (`formatLocalDate(at)` and `formatUTCDate(at)` give the day of a `Date`) | `=`, a list, `<` and `BETWEEN` |
| `bigint()` | a `bigint`, or a `number` that is an integer up to 2^53 | `=`, a list, `<` and `BETWEEN` |
| `float()` | a `number` (`NaN` and an infinite one where the database has them) | `=`, a list, `<` and `BETWEEN` |
| `decimal()` | a text that writes a number, or a `bigint` | `=`, a list, `<` and `BETWEEN` |
| `boolean()` | a boolean | `=`, a list |
| `datetime()` | a `Date`, or a text | `=`, a list, `<` and `BETWEEN` |
| `json()` | what JSON has: an object, a list, a text, a number, a boolean | nothing: compare a value inside the document |
| `passthrough()` | bytes (`Uint8Array`), or a text | `=`, a list, `<` and `BETWEEN` |
| an array column (`stringArray()`, …) | a list of the values of its elements | on PostgreSQL `=` and a list of arrays, on the others nothing |

`null` is taken by every column. The values of a list, the ends of a `BETWEEN` and the keys of `updateMany` are checked one by one.
The two columns of a relation, of `inSubquery` and of `parentRef` are declared by the same function. To compare or write a value of
another type, convert it (`String(n)`), or say the type with `dbCast(value, type)`.

The type of a value compared with an expression (`COUNT(*) > ?`, `TRIM(code) = ?`), with a column of another table in a subquery, or
with a cast behind it (`n = ?::bigint`), and of those of `execute()` and `query()`, is
not checked: they are sent as they are, and the type is yours to choose.

Generated code takes a value of the declared type as it is, and does not look at it again. Check the type of a value from
outside, such as the body of a request, before you pass it to a generated function.

A function that takes conditions for any model types them `CondsOf<typeof DBModel>`. Conditions typed by a base class of your own
(`class Base extends DBModel`) do not pass to `find`.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-87"-->
An integer column reads back as a `bigint`, and `JSON.stringify` throws a `TypeError` on a `bigint` (a JavaScript rule). Convert it before serializing, for example `JSON.stringify(row, (_, v) => (typeof v === 'bigint' ? v.toString() : v))`.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-143"-->
On PostgreSQL, a `@column.uuid()` column adds a `::uuid` cast to its conditions and to the values of INSERT and UPDATE;
`dbUuid(value)` and `dbUuidIn(values)` do the same for a value of your own. Declare a `MONEY` column as
`@column.text()`: it reads as the money text of the driver. On SQLite, a column of an array family stores its list
as JSON text, as `@column.json<T[]>()` does.
<!--@embedoc:end-->

### Overlapping transactions on SQLite (TypeScript)

<!--@embedoc:explanation id="DOC-41"-->
SQLite runs on one connection. Transactions that overlap run one after the other, and a statement outside them waits
until the open transaction ends. A wait longer than `timeout` (seconds, default 30; `0` is no limit) is an error, so do not wait inside a
transaction for work that needs the connection outside it.
<!--@embedoc:end-->

## Models, relations and middleware

<!--@embedoc:explanation id="DOC-42"-->
See [`model`](./api/functions/model.md), [`hasMany`](./api/functions/hasMany.md),
[`DBModel`](./api/classes/DBModel.md) (transactions, raw SQL, query-based models) and
[`createMiddleware`](./api/functions/createMiddleware.md).
A middleware's `execute` also receives the statements of transaction control, in all three languages: `BEGIN`, `COMMIT`, `ROLLBACK`, and the
`SET` of the isolation level where it is a statement of its own. A middleware that counts statements counts them too.
An exception a hook throws after `COMMIT` is returned as a failure of a transaction that has committed; the transaction
is not run again. A hook that does not pass `BEGIN` or `COMMIT` on makes `transaction()` fail.

In SQL you write yourself, do not change the connection's autocommit; use `transaction()`.

In the code generated for Go and Rust, a `@column.passthrough` column is read as a text: an integer as its digits (`"5"`),
bytes as base64, and a decimal without an exponent, which may differ from how the database prints it. Declare a column of integers
`@column.bigint()`.

A byte string cannot be declared as an argument of a `@behavior` method. Write it with `DBModel`; read it from a
`@column.passthrough` column.
Declare a column of bytes (`BYTEA`, `BLOB`, `VARBINARY`) as `@column.passthrough()` on a property of the type `Uint8Array`; it can then be
the key of a relation.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-116"-->
A middleware can stop a commit, for example when the request was aborted: throw instead of passing `COMMIT` on. `COMMIT` is
not sent, the transaction rolls back, and `transaction()` fails with what the hook threw.
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="test/examples/api-middleware.test.ts" block_start="^\s*// #region DBModel\.transaction stop-aborted-commit$" block_end="^\s*// #endregion$"-->
```ts
// One copy of `state` per request
const StopAbortedCommit = createMiddleware({
  state: { signal: undefined as AbortSignal | undefined },
  async execute(next: NextExecute, sql: string, params?: unknown[]) {
    if (sql === 'COMMIT' && this.signal?.aborted) throw new Error('The request was aborted');
    return next(sql, params);
  },
});
const remove = DBModel.use(StopAbortedCommit);
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-118"-->
A method hook such as `find` is not called for the reads of a relation: a condition it adds does not reach the rows of the
relation. Those reads go through `query()`, so filter their rows in a `query` hook. The rows are dropped after they are
read, so a `limit` of the relation counts them too.
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="test/examples/api-middleware.test.ts" block_start="^\s*// #region createMiddleware tenant-of-relation-rows$" block_end="^\s*// #endregion$"-->
```ts
// A relation is read with `query()`, not with `find()`: filter its rows here
const TenantPapers = createMiddleware({
  state: { tenantId: 0n },
  async query(model, next, sql, params) {
    const rows = await next(sql, params);
    if (model.getTableName() !== 'papers') return rows;
    return rows.filter((row) => (row as PaperModel).tenant_id === this.tenantId);
  },
});
const remove = DBModel.use(TenantPapers);
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-134"-->
The rows of a relation are read on the connection of the model they are of, not of the model that declares the relation.
<!--@embedoc:end-->

### Composite keys

<!--@embedoc:explanation id="DOC-85"-->
The values of a composite primary key follow the order of its columns, the order in which the `primaryKey` columns of the model are declared: `findById({ values: [[tenantId, id]] })`.
<!--@embedoc:end-->

### What a write returns

<!--@embedoc:explanation id="DOC-80"-->
A write returns `null`, and with `returning: true` the primary keys of the rows it wrote: `key` lists the key columns and `values` the
key of each row. The generated code returns the same in every language; in Go and Rust `key` lists the names of
the columns (`["id"]`), and for a composite key whose columns have different types each element of `values` is an instance of a
generated class.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-133"-->
A write without `returning` is one statement. `createMany` sends one statement for each set of columns its rows give (a
column left out with `SKIP` makes another set), and `updateMany` sends one statement for all its rows.
<!--@embedoc:end-->

### One row for a key in `updateMany`

<!--@embedoc:explanation id="DOC-81"-->
Give `updateMany` one row for a key. With two rows for the same key in a call, which of their values is kept is not decided on SQLite.

Each key column of a row takes one value, not a list. In TypeScript, a list fails before the statement is sent. Check the type of a value that comes from outside the application before you pass it. In the conditions of `find`, `update` and `delete`, a list means `IN` and selects every row it names.
<!--@embedoc:end-->

### Very many rows

<!--@embedoc:explanation id="DOC-91"-->
Read and write very many rows in parts.
<!--@embedoc:end-->

### Lists and SQL parameters

<!--@embedoc:explanation id="DOC-100"-->
On PostgreSQL and SQLite, a list in a condition, the keys of `findById` and of a relation read, and the rows of `createMany` and
`updateMany` are bound as one parameter (on PostgreSQL, one per column of a list of rows or tuples), so the statement does not
change with the length of the list, and the statements of one operation have one text in a log.

On PostgreSQL and SQLite, these are not one parameter either:

- a list that holds a SQL value such as `dbNow()`, in a condition or in the rows of a `createMany`: one parameter per value.
- on SQLite, a list of `DBModel` that holds a number beyond 1e115, or below 1e-80 and not 0, in size: one parameter per value.
- a list of `DBModel` in a condition written as text that goes on after the `IN (?)` or holds it in parentheses, such as `'code IN (?) AND id = 1'`: one parameter per value. End the text with the list, or write two conditions,
  `[['code IN (?)', codes], ['id = 1']]`, and the list is one.
- a tuple with another number of values than the columns, or with `SKIP`: a mistake in the call, written value by value.

An empty list matches no row, and its statement is another text.
The text of a statement can differ between `DBModel` and the generated code of the same method, as that of `createMany` does: count and
group the two apart in a log. The values, the rows and the number of statements are the same.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-115"-->
`DBModel` writes the number of `limit` into the statement and sends `offset` as a parameter, so the statement text is one
for each different limit, whatever the page.
<!--@embedoc:end-->

### Database types with limits

<!--@embedoc:explanation id="DOC-104"-->
| Where | What happens | What you can do |
|---|---|---|
| An upsert (`create` or `createMany` with `onConflict`) whose `onConflictUpdate` names a column that a row leaves out, with `SKIP` or by not writing it | in a row that is already there the column is not kept: it becomes the default of the column, or `NULL` where it has none | give `onConflictUpdate: 'all'`, which updates the columns each row writes and keeps the others, or leave the column out of the list |

| TypeScript, a PostgreSQL `NUMERIC` column declared `@column.bigint()` | a list write with a value beyond 64 bits fails | declare it `@column.decimal()` |
| A text column (`VARCHAR`, `TEXT`) declared `@column.bigint()` or `@column.boolean()` | the text stored for a value differs by database, language and way of writing (`true`, `1` or `1.0`), and reading it can fail | declare it `@column.text()`, and write the text |
| Generated code on SQLite 3.47 to 3.51 (better-sqlite3 11.5 to 12.8), a list with a float of about 1e118 or more, or about 1e-83 or less, in a list write or a condition | its last digits can change, and a condition can miss its row, with no failure | use SQLite 3.53 or later (3.52 was not checked), or write and find such a value one at a time |

| A `REAL` (PostgreSQL) column as the key of a relation | do not use one: a value that four bytes do not hold exactly, such as 0.1, can have no related rows; and between a column of four bytes and one of eight (`REAL` and `DOUBLE PRECISION`) a row can be missing or go to a parent the database does not hold equal (0.1 and 0.10000000149011612) | make the key `DOUBLE PRECISION` or a decimal, and give both columns the same type |
| PostgreSQL, `DBModel`, a `REAL` column as the key of an `updateMany` | a row whose key four bytes do not hold exactly, such as 0.1, is not written | use another key, or write the row with `update` |
| A column declared `@column.json()` compared as a whole: with `=`, in a list, or in a list of keys of two columns or more | it fails, and so does a relation, `inSubquery` or `parentRef` that has it as a key | compare a value inside the document: on PostgreSQL `["doc->>'a' = ?", value]`, with the value as text, where the text `"7"` and the number `7` are the same; on SQLite `["json_extract(doc, '$.a') = ?", value]`, with the value in its own type; as a key, have the value in a column of its own type, and declare a `VARCHAR` or a `TEXT` column that holds a text `@column.text()` |

| SQLite, a number written to a `decimal()` column that is `TEXT` in the database | SQLite writes the number with 15 significant digits | write the value as a string |
| SQLite, bytes given to SQL of your own in Go and Rust | they are stored, and compared, as `TEXT`: `=` finds a row written in the same way, and not one that holds the bytes as a `BLOB`, such as one written by another tool or language; there is no failure | write and find the column in the same way, from the same language |
| TypeScript on PostgreSQL, a text given for a `BYTEA` column to a `create`, a `createMany` of texts alone, or a condition (`=`, `IN`) | PostgreSQL reads it in its own notation (`\x` and hexadecimal digits, or backslash escapes); beside a byte string in a `createMany`, an `updateMany` or a `findById` it is taken as its UTF-8 bytes | give the bytes: `Buffer.from(text)` |
| The generated code of Rust on PostgreSQL, a `BIT(n)` column declared `@column.text()` | it is read, but a write to it and a condition on it fail (`error serializing parameter`) | in SQL of your own, write the digits with `CAST(CAST(? AS TEXT) AS BIT(n))` |
| A condition on a column of a joined table, written as text (`'notes.due IN (?)'`) | the type of the column is not known: a `Date` is compared as a time, which finds another day in a `DATE` column | write the column of the model: `` [sql`${Note.due} IN (?)`, dates] ``; or give the day as text (`'2026-06-02'`). In TypeScript this form does not type-check when the two models have any column of the same name with different types: write the column as `Note.due as Column<string, any>`, with the type of the value of the column (`Column` is exported by litedbmodel) |

| PostgreSQL, `DBModel`, a `DECIMAL` or `NUMERIC` column declared `@column.float()` | reading the column fails, as a number would lose digits | declare it `@column.decimal()` |
| PostgreSQL, `DBModel`, a list of keys of two columns or more, one of them a `VARCHAR` column declared `@column.decimal()` or a `BIT` column declared `@column.bigint()` | the statement fails (`operator does not exist`) | declare the column as it is |
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-106"-->
A PostgreSQL `BIT(1)` column declared as a boolean, and a `BIT(n)` column declared as an integer, are read as the value their
bits hold. To write one, or to compare one in a condition, declare it `@column.text()` and give its digits (`'00000101'`), but
not in the generated code of Rust (see the table above). A
`VARBIT` column and an array of bits are read as text only. An `execute` middleware is given the digits of such a column in TypeScript,
and its value in Go and Rust.
<!--@embedoc:end-->

### Relations in a `@behavior` method

<!--@embedoc:explanation id="DOC-114"-->
A method returns your model, and a relation is read from it when you use it, with one statement for all the rows read
together. A second statement is sent only when a text key may have a match that is written differently, as with a
collation that ignores case. Awaiting a relation in the method only reads it beforehand: the type you get and the way you
read the relation are the same.

In Go, keeping a row keeps the rows of the same read in memory.
In Go, the keys of a relation are taken from the rows when it is first used: from before you start using a relation until
you stop using it, do not write the key columns of the rows of the same read from another goroutine.
<!--@embedoc:end-->

### Transactions in a `@behavior` method

<!--@embedoc:explanation id="DOC-43"-->
A `@behavior` method calls `transaction()` and `withWriter()` the same way other code does (also on a base made with
`createDBBase()`). The generated code of all three languages opens them where the method does, with the options the method
gives. Naming a `connection` in the options fails when the code is generated.
<!--@embedoc:end-->

### A condition value that may be missing

<!--@embedoc:explanation id="DOC-44"-->
In a `@behavior` method, a condition value that may be `null` (`IS NULL`) and may also be `undefined` (no row was found)
fails when the code is generated, because the other languages have only one of the two. Write which one you mean with
`?? null`, or leave the condition out with `?? SKIP`.
<!--@embedoc:end-->

### `limit` and `offset` that may be left out

<!--@embedoc:explanation id="DOC-90"-->
In a `@behavior` method, `limit` and `offset` can be arguments that may be left out (`limit?: Int`). When one is left
out, its clause is not in the statement, and without a `limit` the model's `findHardLimit` applies, as in `find()`.
`limit` and `offset` take 0 or more; a negative one fails as in `find()`: an argument before the statement is sent, a
constant when the code is
generated. On SQLite, give `offset` together with `limit`: its SQL has no `OFFSET` without a `LIMIT`.
<!--@embedoc:end-->

### Fields left out of a value written to a JSON column

<!--@embedoc:explanation id="DOC-45"-->
In the type of a value written to a JSON column, a field `zip?: string` that you do not pass is not written; a field
`zip?: string | null` that you do not pass is not written in TypeScript, and is written as `null` in the other languages.

In Go and Rust, a document passed as a value of a declared type has its declared fields alone, so a field
the type does not declare is not written; TypeScript writes all of what you pass, as `DBModel` does. A document read from
a JSON column is its text in those languages, with all of its fields.
<!--@embedoc:end-->

### A JSON document you already have as text

<!--@embedoc:explanation id="DOC-46"-->
A string passed for a JSON column is written as a value in TypeScript (a JSON string), as `DBModel` does, and as the JSON
text itself in the Go and Rust runtimes. To write a document in every language, cast the text,
`[Paper.doc, dbCast(text, 'jsonb')]`, or pass an object of a declared type.
A constant string written inside a method is written as a JSON string in every language.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-89"-->
The order of the keys in the JSON text written to a JSON column is not part of the contract: TypeScript places integer-like keys such as `"2"` first.
<!--@embedoc:end-->

### Failures of a generated function

<!--@embedoc:explanation id="DOC-88"-->
When a statement of a generated function fails, Go and Rust return an error that unwraps to `SqlFailure` or `LimitExceededError` (`errors.As`, `source()`). In TypeScript the `@behavior` method throws the original error itself.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-122"-->
The generated functions of TypeScript do not check the types of their arguments as they run. Pass them values of
the declared types, and check a value from outside before you pass it. Check the calls with `tsc`.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-105"-->
A database failure carries the database's own message, which can quote a row: a duplicate key names its value
on PostgreSQL in the detail of the error. Where such values must not reach a log, log only the `kind`
of the failure. `DBModel` in TypeScript writes a failed query, its SQL and the driver's error to
`console.error` unless the configuration gives a `logger` of your own.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-102"-->
> **Validate what comes from outside.** Check a value taken from a request, a file or a queue against the type of its column
> before you give it to a query. In TypeScript the types are checked when the code is compiled; do not count on a check at
> run time there. A value of another type can select rows you did not mean to.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-125"-->
With `join` and no `select`, the row has the columns of both tables, and of two columns of the same name, such as `id`, the one of the later table. Write a `select` that names the table of each column, as `users.id, users.name`. In a condition and an order a column of a model stands alone, but for the columns of a composite key: where the joined table has one of the same name, name the table in a text, as `['users.id', ids]` and `order: 'users.id'`.
<!--@embedoc:end-->

## Conditions with `sql`

<!--@embedoc:explanation id="DOC-12"-->
A condition is a `[Column, value]` tuple, or a `sql` template for anything else than equality.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-47"-->
See the [`sql`](./api/functions/sql.md) function.
Pass a `Date` in one of these two forms: with one column it is then passed the way a write to that column passes it.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-86"-->
On PostgreSQL and SQLite, a `?` in the SQL text of a condition or of a raw statement is a placeholder unless it is inside a string literal, a quoted name, a `--` or `/* */` comment, or a dollar-quoted string of PostgreSQL.
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="test/examples/api-conditions.test.ts" block_start="^// #region conditions " block_end="^// #endregion$"-->
```ts
import { DBModel, Middleware, model, column, sql } from 'litedbmodel';

@model('team_members')
class MemberModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
  @column.bigint() age?: bigint;
  @column.text() status?: string;
  @column.text() deleted_at?: string;
}
const Member = MemberModel.asModel();

async function search(text: string, minAge: bigint, statuses: string[]) {
  const names = (members: MemberModel[]) => members.map((m) => m.name);

  return {
    // `?` placeholders in the template, values in the tuple
    between: names(await Member.find([[sql`${Member.age} BETWEEN ? AND ?`, [minAge, 65n]]])),
    // A list: write the parentheses yourself
    inList: names(await Member.find([sql`${Member.status} IN (${statuses})`])),
    inTuple: names(await Member.find([[sql`${Member.status} IN (?)`, statuses]])),
    // No value
    alive: names(await Member.find([sql`${Member.deleted_at} IS NULL`])),
    // Values written in the template become parameters
    older: names(await Member.find([sql`${Member.age} > ${minAge}`])),
    // LIKE on text that may contain % or _ (the escape character as a value works on all three databases)
    contains: names(await Member.find([[sql`${Member.name} LIKE ? ESCAPE ?`, [Member.makeLikeString(text), '\\']]])),
  };
}
```
<!--@embedoc:end-->

## Differences between languages

### Values

<!--@embedoc:explanation id="DOC-135"-->
| What | TypeScript | Go and Rust |
|---|---|---|
| A `json` column read | the decoded value | the JSON text |
| A text written to a `json` column | written as a JSON string (`"a"`) | a text argument is written as the text of the document; an argument declared an object or an array is written as that document |
| A field not given of a `json` value (`zip?: string \| null`) | not written | written as `null` (`zip?: string` alone is not written) |
| A `passthrough()` column | the value of the driver | a text: an integer as its digits, bytes as base64 |
| An integer | `bigint` | a 64-bit integer |
| A date or time written | a `Date` or a text | a text |
| Bytes written | `Uint8Array` | a base64 text |
| A PostgreSQL column of no declared type, in SQL of your own | the value of the driver | a text; in Rust some types (geometric, multirange and others) fail: select them as `::text` |
| The keys a write returns (`returning: true`) | `key` holds the columns, `values` the values | `key` holds the column names; a key of columns of different types is a named type |
<!--@embedoc:end-->

### Rows read

<!--@embedoc:explanation id="DOC-136"-->
| What | TypeScript | Go | Rust |
|---|---|---|---|
| A column of the table the model does not declare | on the row | dropped | dropped |
| A declared column missing from the result | `undefined` | a `?` column is `nil`, another fails | the same (`None`) |
| A row narrowed by `select` | the model; a column not read is `undefined` | a type of the columns read: using another does not compile | a type of the columns read: using another does not compile |
| A `NULL` in a column that holds none | generated code fails, `find` of `DBModel` gives `null` | fails | fails |
| A relation | `await user.posts` | `user.Posts(ctx)` | `user.posts()` |
| Reading a relation again | `user.clearRelationCache()` | `user.ClearRelations()` | `user.clear_relations()` |
| Comparing and making rows | | rows of different reads are not equal by `==`; make a row with the names of its fields | make a row with `..Default::default()`, and add `..` to take one apart |

In Go, a relation takes the keys from all the rows of the read at its first use: do not write a key column of any of them from
another goroutine at the same time, or without waiting for that write to end. This is so too where each goroutine has a row of its
own and writes only that one. Other columns can be written.
<!--@embedoc:end-->

### Type checks

<!--@embedoc:explanation id="DOC-137"-->
| What | TypeScript, Go and Rust |
|---|---|
| An argument of another type | does not compile |
| An object argument | its type |
<!--@embedoc:end-->

### Transactions

<!--@embedoc:explanation id="DOC-138"-->
| What | TypeScript | Go | Rust |
|---|---|---|---|
| An isolation level option | not in `DBModel.transaction` | yes | yes |
| A read on a lost connection, outside a transaction, sent again | once, a statement known only to read | no | no |
| `transaction()` inside a transaction you began yourself (with `BEGIN` in SQL, or on a connection you gave) | fails before the function runs; your transaction stays open | the same | the same |
| A statement time limit (`queryTimeout`) not set | 30 seconds on PostgreSQL | none | none |
| A statement after the transaction function returned | fails, and is logged once | returns a failure | does not compile |
| Transactions at the same time on SQLite | one after the other on one connection; wait up to `timeout` | a connection per request; wait up to `busy_timeout` (5 seconds in Go) | as in Go |

| `forUpdate` and `forShare` on SQLite, in a transaction of `transaction()` or of a connection you gave (after a `BEGIN` you wrote as raw SQL none is taken) | lock the writes to the whole database until it ends; ask for the lock before any other read, or it can fail at once as busy. A model of a view names its table with `updateTable` | the same | the same |
| Setting the isolation level on PostgreSQL | `BEGIN ISOLATION LEVEL …` | the same | `SET TRANSACTION …` after `BEGIN` |

A connection can break while nobody uses it: the server restarts, or closes it after its idle time. The next request then runs on
another connection.
<!--@embedoc:end-->

### Connections and settings

<!--@embedoc:explanation id="DOC-139"-->
| What | TypeScript | Go | Rust |
|---|---|---|---|
| `max` | applies | applies | applies |
| `minPool` | applies on PostgreSQL | does not apply | does not apply |
| `keepAlive` | TCP keep-alive | the same on PostgreSQL | as in Go |
| `idleTimeoutMillis` | closed by a timer; a SQLite file only when it is written, once no request and no transaction uses it | closed by a timer | closed by a timer |
| `queryTimeout` on SQLite | a statement is not stopped; a time that is set gives one warning | a statement over the time fails before its first row or between two rows, and the connection can be used after it; the search for one row after the first is not stopped | a statement over the time fails, and the connection can be used after it |

| PostgreSQL TLS when not set | the `pg` default and `PGSSLMODE` | `PGSSLMODE` and the like; plain without them | `sslmode` of the connection string; `PGSSLMODE` is not read |
| SQLite defaults | WAL; foreign keys as the driver | WAL, foreign keys, a 5 second wait | foreign keys |

| Passing a connection you opened | a pool or a connection | `*sql.DB` | implement `UserConnection` and call `with_connection` |
<!--@embedoc:end-->

### Requests, middleware and logs

<!--@embedoc:explanation id="DOC-140"-->
| What | TypeScript | Go | Rust |
|---|---|---|---|
| Opening a request scope in a web server | nothing to write on a Node HTTP server | nothing to write: pass on the context of the `net/http` request | each request: `LiteDBModelLayer` registered in axum (tower), or `Middleware::run` in `blocking` |
| Registering a middleware | `createMiddleware`, `use` | `NewMiddleware`, `RegisterMiddleware` | `create_middleware`, `use_middleware` |
| What a hook of an operation receives | the model and the arguments | the model name and the call | the same as Go |
| Logging SQL | the `logger` of the configuration | a `Logger` middleware | the same as Go |
| Passing your usual logger | an object of the `Logger` shape | `*slog.Logger` | implement the trait |
<!--@embedoc:end-->

### Generation

<!--@embedoc:explanation id="DOC-141"-->
| What | TypeScript | Go and Rust |
|---|---|---|
| One form that cannot be generated | that method runs as written | no method is generated, and every place is reported with what to write instead |
| A failure of the driver | the driver's error | `SqlFailure`, a failure with a kind |
<!--@embedoc:end-->
