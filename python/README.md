# litedbmodel-runtime (Python)

The Python leg of the litedbmodel v2 SCP multi-language runtime. A `bc generate --lang python-native`
module is plain Python with no behavior-contracts runtime; it calls the plain-argument functions of
`litedbmodel_runtime.rt`, which this package wires to the central execute/run seam, connection
routing, transactions, and the render-layer placeholder resolution. Semantics-identical to the TS reference (`src/scp`).

## Calling a generated module

Generate the module:

```bash
bc generate --from <model>.ts --behavior <Class> --out <module>.py --lang python-native
```

Its entries are module-level functions (snake_case names, authored parameter names). The execution
context the statements run on is bound around the call with `with_leaf_transport()`:

```python
from litedbmodel_runtime import with_leaf_transport
import behaviors_postgres as repo

rows = with_leaf_transport(driver_or_ctx, "postgres", lambda: repo.find_by_email(email="a@b.c"))
```

`driver_or_ctx` is a driver (`SqliteDriver`, `PostgresDriver`, `MysqlDriver`) or an `ExecutionContext` (a
routed context resolves its connection per statement). The binding is a `ContextVar`, so it follows the call
into the worker threads of a parallel stage. Open it once per request rather than once per call.

A write runs only inside a transaction. Outside one it raises `WriteOutsideTransactionError` (the `__cause__` of the
module's `BehaviorError`), and nothing is sent to the database:

```python
from litedbmodel_runtime import context_for_driver, transaction, with_leaf_transport

ctx = context_for_driver(driver)
with_leaf_transport(ctx, "postgres", lambda: transaction(ctx, lambda: repo.create_user(email="a@b.c"), None, "postgres"))
```

The transaction must be open on the same driver or context. SQL you run yourself with `raw_execute()` or `raw_query()` is
not checked.

A middleware sees every statement, `BEGIN`, `COMMIT` and `ROLLBACK` included, and need not call `next`. A transaction whose
`COMMIT` is not passed on is not committed: it is rolled back, although `transaction()` returns the value of its function.

An integer beyond 64 bits in an integer column fails with `TYPE_MISMATCH`. `MysqlDriver` tells such a `BIGINT UNSIGNED` apart. With
a driver or a middleware of your own, the generated module returns the integer as it is given.

`SqliteDriver(conn)` takes a `sqlite3` connection as you opened it, and does not change its settings:

- A write of a generated module also runs in a transaction you started with `conn.execute("BEGIN")`. Nothing is committed
  or rolled back for you.
- `with conn:` alone starts no transaction, so the first write in it fails. Run `conn.execute("BEGIN")` first, or use
  `transaction()`.
- With `autocommit=False` (Python 3.12) `sqlite3` keeps a transaction open all the time: writes run in it, and you commit
  with `conn.commit()`. `transaction()` fails on such a connection.
- A write you run yourself with `raw_execute()` outside a transaction is committed by itself, and undone when it fails.
  `with conn:` and `conn.rollback()` do not undo it.
- Do not write from several threads at once on one connection. Open one per thread, or let one write at a time:
  `sqlite3` keeps one transaction for the connection, so one thread's write ends up in another's.
- The connection's `row_factory` does not affect a generated module. A `text_factory` does: with one that returns neither
  `str` nor `bytes`, a text column fails with `TYPE_MISMATCH`.

A statement failure surfaces as the module's `BehaviorError` (`OP_FAILED`). Its `__cause__` is the driver's own
error (`sqlite3.IntegrityError`, `psycopg.errors.UniqueViolation`, `pymysql.err.IntegrityError`, …), or
`LimitExceededError` for a relation past its cap. `sql_failure_of()` tells what failed the same way on every
database:

```python
from litedbmodel_runtime import sql_failure_of

try:
    ...
except repo.BehaviorError as e:
    failure = sql_failure_of(e)          # None when no SQL statement failed
    if failure is not None and failure.constraint == "unique":
        return conflict()
    raise
```

`kind` is `constraint_violation`, `foreign_key_violation`, `retryable` (a deadlock, a serialization failure, a lock
wait timeout) or `driver_error`; `constraint` is `unique` (a primary key included), `foreign_key`, `not_null`,
`check` or `None`; `cause` is the driver's error. The message of a failure comes from the database and may hold values of
the row (PostgreSQL: `Key (email)=(a@b.c) already exists.`; MySQL: `Duplicate entry 'a@b.c' for key …`). Log `kind` and
`constraint` where such values must not appear.

## Values

A cell comes back as its column's declared type. DECIMAL / NUMERIC, date and time types, `interval`, JSON and UUID
are the server's text, unchanged: `500.00`, `2026-06-01 04:30:00.5+00`, `{"a": [true, null]}`. SQLite stores a
DECIMAL as a number, so its text is that number's (`500.00` reads `500`). A connection you open yourself and hand to
a driver converts these types as its driver is configured to; a JSON array then does not read as a string.

> **Check the type of external values before passing them.** Argument types are not checked at run time. A
> value of another type than the column can match rows you did not intend. Validate values taken from a request
> body or a similar source first.

The package has no behavior-contracts dependency.

## Layout

```
python/
  pyproject.toml                       # PyPI package (litedbmodel-runtime), version-synced from package.json
  litedbmodel_runtime/
    leaves.py                          # with_leaf_transport(), and the steps of a statement that need its values
    rt.py                              # the statement and cell functions a generated module calls
    exec_context.py                    # the ExecutionContext + central execute/run seam + transactions
    connection_routing.py              # reader/writer + named-connection routing
    driver.py / dialect.py / errors.py / middleware.py / tx_options.py
  conformance/
    behaviors_<dialect>.py             # generated python-native modules for the live-DB corpus
    livedb_runner.py                   # the live-DB corpus runner
  orm_bench/                           # the ORM-bench cell (generated modules + harness)
  tests/                               # pytest runtime tests
```

## Running

```bash
python3 -m pip install './python[test]' && python3 -m pytest python/tests
```
