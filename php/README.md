# litedbmodel/runtime (PHP)

<!--@embedoc:explanation id="DOC-66"-->
The PHP runtime of litedbmodel: the package that the code `generateBehaviors` makes from your models calls.
For the class in [Generate code from your models](https://github.com/foo-ogawa/litedbmodel/blob/main/README.md#generate-code-from-your-models), the function is `$repo::withPosts($id)` on the generated class.

API reference: [docs/api/php](../docs/api/php/README.md).
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-144"-->
The Python and PHP runtimes do not depend on behavior-contracts. The Python runtime installs no other package: install the
driver of your database yourself, `psycopg` for PostgreSQL and `pymysql` for MySQL (SQLite needs none). The PHP runtime
needs the `json`, `mbstring` and `pdo` extensions, and the PDO driver of your database (`pdo_pgsql`, `pdo_mysql` or
`pdo_sqlite`).
<!--@embedoc:end-->

## Usage

<!--@embedoc:explanation id="DOC-67"-->
Generate the module from your repository class with [`generateBehaviors`](../docs/api/functions/generateBehaviors.md) (`lang: 'php'`).
Its `require` returns an object whose public static methods are your functions. The examples below call the module
generated from the benchmark model (a `benchmark_users` table).

The argument types are checked by static analysis and by callers with `strict_types=1`; the generated methods do not check them again at run time.
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="php/tests/ExamplesTest.php" region="readme-imports" lang="php"-->
```php
use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Middleware;
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-83"-->
A row given to a function is an instance of its generated class, not a `\stdClass`:
`createMany([new NewUser(email: 'a@x', name: 'A')])`.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-123"-->
PHP checks the declared types of the parameters of the generated methods, as the mode of the calling file says
(`declare(strict_types=1)`), and not the elements of a list. Check the calls with static analysis.
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-68"-->
Configure the database once, at start-up. PostgreSQL and MySQL also take `host`, `port`, `user` and `password`
([`DBModel::setConfig`](../docs/api/php/classes/DBModel.md)). MySQL's TLS and public key settings are the `mysql` key, and PostgreSQL's
TLS is the `postgres` key, or `PGSSLMODE` without it ([TLS](../docs/usage.md#tls-in-the-go-python-php-and-rust-runtimes)).
The strings your application passes are in UTF-8:
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="php/tests/ExamplesTest.php" region="readme-config" lang="php"-->
```php
// once, at start-up
DBModel::setConfig(['driver' => 'sqlite', 'database' => $file]);
$repo = require __DIR__ . '/../orm_bench/behaviors_sqlite.php'; // your generated module
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-69"-->
PHP is supported where a script runs once for each request or command (PHP-FPM, mod_php, the
command line). A script that keeps running and serves one request or job after another (Swoole, RoadRunner, FrankenPHP's worker
mode, a queue worker) is not supported.

A web request needs nothing more: it uses one connection per pool. While a `Fiber` is suspended inside a transaction, a
`Middleware::run` or a `Leaves::withTransport`, a statement from elsewhere and another of the three fail before anything is
sent (`ConcurrentFiberError`). A transaction that ends while a `Fiber` is suspended inside it is rolled back and fails. A
`Fiber` started inside them can run statements, which are part of them: do not run an event loop that serves other work
inside a transaction, since its statements cannot be told from those.

A command wraps its work in `Middleware::run`:
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="php/tests/ExamplesTest.php" region="readme-run" lang="php"-->
```php
$user = Middleware::run(static function () use ($repo) { // one connection for the whole unit of work
    // a write runs inside a transaction: COMMIT when the closure returns, ROLLBACK when it throws
    DBModel::transaction(static fn () => $repo::create('ann@example.com', 'Ann'));

    return $repo::findUnique('ann@example.com');
});
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-70"-->
A write runs inside a transaction. When a statement in it fails and the database rolls
the transaction back, the call fails even if the closure goes on (a failure of kind `transaction_rolled_back`):
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="php/tests/ExamplesTest.php" region="readme-transaction" lang="php"-->
```php
DBModel::transaction(static function () use ($repo): void {
    $user = $repo::findUnique('ann@example.com');
    $repo::update($user->id, 'Anne');
});
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-71"-->
To run generated calls on a connection you opened yourself, pass it with `Leaves::withTransport`: a `\PDO`,
or an `ExecutionContext` of your own. The wrapped call is a connection scope of its own:
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="php/tests/ExamplesTest.php" region="readme-connection" lang="php"-->
```php
$pdo = new \PDO("sqlite:{$file}"); // a connection you opened
$user = \LiteDbModel\Runtime\Leaves::withTransport($pdo, 'sqlite', static fn () => $repo::findUnique('ann@example.com'));
```
<!--@embedoc:end-->

### Overlapping transactions on SQLite

<!--@embedoc:explanation id="DOC-14"-->
A PHP process serves one request at a time and does not run two transactions of one connection at once. Processes that write one SQLite file wait for one another: a statement waits on a locked database for the `timeout` seconds of the configuration (60 seconds, the default of PDO, unless it is set) and then fails with a retryable `SqlFailure` (`SQLITE_BUSY`).
<!--@embedoc:end-->
