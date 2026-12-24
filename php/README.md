# litedbmodel/runtime (PHP)

The PHP leg of the litedbmodel v2 SCP multi-language runtime. A `bc generate --lang php-native` module
is plain PHP with no behavior-contracts runtime; it calls the static methods of `Rt`, which this package
wires to the central execute/run seam, connection routing, transactions, and the render-layer placeholder
resolution. Semantics-identical to the TS reference (`src/scp`).

The generated module reproduces the frozen corpus byte-for-byte: same SQL across all three dialects,
executed on real PDO SQLite and on the live PG/MySQL cross-language pass.

## Calling a generated module

Generate the module:

```bash
bc generate --from <model>.ts --behavior <Class> --out <module>.php --lang php-native
```

Its `require` returns an object whose public static methods are the authored entries. The execution
context the statements run on is bound around the call with `Leaves::withTransport()`:

```php
$repo = require 'behaviors_postgres.php';
$rows = Leaves::withTransport($pdoOrCtx, 'postgres', static fn () => $repo::findByEmail('a@b.c'));
```

`$pdoOrCtx` is a raw `\PDO` or an `ExecutionContext` (a routed context resolves its connection per
statement). A statement failure surfaces as `\BehaviorContractsNative\BehaviorError` (`OP_FAILED`)
with the driver's own `\PDOException`, or the `LimitExceededError`, as its previous exception.

A write runs only inside a transaction. Outside one it fails with `WriteOutsideTransactionError` (the previous exception of
the `BehaviorError`), and nothing is sent to the database:

```php
$ctx = Context::forPdo($pdo);
Leaves::withTransport($ctx, 'postgres', static fn () => transaction($ctx, static fn () => $repo::createUser('a@b.c'), null, 'postgres'));
```

The transaction must be open on the same `\PDO` or context; with a routed context use `routedTransaction()`. SQL you run
yourself with `rawExecute()` or `rawQuery()` is not checked.

A middleware sees every statement, `BEGIN`, `COMMIT` and `ROLLBACK` included, and need not call `$next`. A transaction whose
`COMMIT` is not passed on is not committed: it is rolled back, although `transaction()` returns the value of its function.

When the connection is lost, `transaction()` connects again and runs its body again from the start. If the body catches the
lost connection and goes on, its next statement fails and the body runs a second time. The server has undone the writes of
the first run, so they are not doubled.

A raw `\PDO` may have any error mode, fetch mode and prepare mode: a failure is thrown in each of them, and its
attributes are not changed. What depends on how you opened it:

- A transaction you started yourself (`beginTransaction()`, or `BEGIN` with `exec()`) stays yours: statements run in it,
  also writes, and `transaction()` fails without running anything, because its `COMMIT` or `ROLLBACK` would end yours.
  On SQLite, PHP 8.3 and older do not see a transaction started with `exec('BEGIN')`, and a write in it fails: use
  `beginTransaction()`.
- MySQL: a write with `RETURNING` needs a connection of `LiveDb::mysql()` or `setConfig()`; on another one it fails
  with a syntax error, and writes nothing. A `LIMIT ?` needs `\PDO::ATTR_EMULATE_PREPARES => false` (PDO's default
  is `true`), and fails with a syntax error without it. The `changes` of an `UPDATE` count the rows it matched only
  with `\PDO::MYSQL_ATTR_FOUND_ROWS => true` (`\Pdo\Mysql::ATTR_FOUND_ROWS` from PHP 8.4), else the rows it changed.
- `\PDO::ATTR_STRINGIFY_FETCHES` turns numbers and booleans into strings, which fail as `TYPE_MISMATCH`.
  `\PDO::ATTR_ORACLE_NULLS` changes empty strings and `NULL` before the runtime sees them.

On MySQL, do not write a `BIT` column one row at a time with an integer or `true`. PDO sends it as text, and the column stores
the bytes of the digits: writing `5` succeeds and saves 53. A `BIT(1)` column fails instead. Write it with a generated
`createMany` or `updateMany`, or with `CAST(? AS UNSIGNED)` in SQL of your own. In a condition compare it with
`CAST(? AS UNSIGNED)` too. `false` is written as 0 by `VALUES (?)` of an `INSERT`, and by `column = ?` in `UPDATE … SET` and
`ON DUPLICATE KEY UPDATE`. It is sent as text, like the others, in `INSERT … SET`, and after a comment, a function that holds
a `?` (`COALESCE(?, 1)`), or a string that holds a `?`, holds a `\`, or is in double quotes.

In the SQL of a statement every `?` outside a string, a quoted name or a comment is a parameter. For the PostgreSQL
operators `?`, `?|` and `?&` use the functions `jsonb_exists`, `jsonb_exists_any` and `jsonb_exists_all`.

`SqlFailure::of()` classifies a failure the same way on PostgreSQL, MySQL and SQLite, whether it came from a
generated module, a statement, or `transaction()`. It answers `null` for an error that is not the database's:

```php
try {
    Leaves::withTransport($ctx, 'postgres', static fn () => transaction($ctx, static fn () => $repo::createUser('a@b.c'), null, 'postgres'));
} catch (\BehaviorContractsNative\BehaviorError $e) {
    if (SqlFailure::of($e)?->constraint === SqlFailure::UNIQUE) {
        return conflict();
    }
    throw $e;
}
```

`kind` is `constraint_violation`, `foreign_key_violation`, `retryable` or `driver_error`; `constraint` is
`unique`, `foreign_key`, `not_null` or `check`; `wrapped` is the `\PDOException`. A write that was not sent has the kind
`write_outside_transaction` or `write_in_read_only_context` (inside `withWriter()`).

The message of a failure comes from the database and may hold values of the row (PostgreSQL:
`Key (email)=(a@b.c) already exists.`; MySQL: `Duplicate entry 'a@b.c' for key …`). Log `kind` and `constraint` where such
values must not appear.

> **Check the type of external values before passing them.** A parameter of a generated function has its declared type,
> which PHP checks, or converts to, by the `strict_types` of the calling file. The elements of a list and the values of
> hand-written SQL are not checked: a value of another type than the column can match rows you did not intend. Validate
> values taken from a request body or a similar source first.

The package has no behavior-contracts dependency.

## Layout

```
php/
  composer.json                       # package litedbmodel/runtime
  src/Leaves.php                      # withTransport(): binds the context a module runs on
  src/Rt.php                          # the statement functions a module calls
  src/Field.php                       # reads one field of such a row as its declared type
  src/ExecutionContext.php            # the ExecutionContext + central execute/run/runGuarded seam + transaction()
  src/Runtime.php                     # the in-source version mirror (scripts/sync-versions.mjs SSoT)
  src/StaticBundle.php                # the render-layer placeholder resolution (?→$N, a PG array literal)
  src/Dialect.php                     # dialect strategy (finalizePlaceholders / orderByNulls)
  src/SqlFailure.php                  # PDO error → SCP failure mapping (port of src/scp/errors.ts)
  conformance/behaviors_<dialect>.php # generated php-native modules for the live-DB corpus
  conformance/livedb_runner.php       # the live-DB corpus runner
  orm_bench/                          # the ORM-bench cell (generated modules + harness)
  tests/                              # phpunit runtime tests
```

## Running

```bash
cd php && composer install && ./vendor/bin/phpunit
```
