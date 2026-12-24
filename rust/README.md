# litedbmodel_runtime (Rust)

The Rust leg of the litedbmodel v2 multi-language runtime: what the module that `bc generate --lang rust-typed-native`
writes from your endpoints calls. A generated function is an `async fn` that takes ordinary values and returns your
types. The runtime runs its SQL on PostgreSQL, MySQL (feature `livedb`) or SQLite.

```toml
[dependencies]
litedbmodel_runtime = { version = "2", features = ["livedb"] } # without the feature: SQLite only
tokio = { version = "1", features = ["rt-multi-thread", "macros"] }
```

- `rt` — what generated code calls: `query`, `query_opt`, `query_one`, `run` and the column readers of `Row`.
- `exec_context` — `ExecutionContext` (which database, which transaction) and `transaction`.
- `blocking` — the same for code that is not async.
- `connection_routing` — reader and writer, named connections, pool settings.
- `middleware` — `SqlHook`, which sees and may change every statement.
- `errors` — `SqlFailure` and `sql_failure_of`.
- `driver` — `Driver` and `Connection`, to run on a database client of your own.

## Calling generated code

Take the generated modules in through a `mod` that allows what their names, types and argument lists can set off in rustc
and in clippy:

```rust
#[allow(non_camel_case_types, clippy::too_many_arguments, clippy::type_complexity)]
mod gen {
    pub mod postgres; // src/gen/postgres.rs, written by `bc generate`
}
use gen::postgres::usersWithPosts;
```

A function has the name you gave the endpoint. It runs in the context that you set around it:

```rust
use litedbmodel_runtime::{for_driver, with_ambient_context, PostgresDriver};
use std::sync::Arc;

let ctx = for_driver(Arc::new(PostgresDriver::connect(&url)?));
let users = with_ambient_context(&ctx, usersWithPosts()).await?;
```

A context is a value that costs one reference count to clone. A task started with `tokio::spawn` does not inherit it:
call `with_ambient_context` inside the task.

Without async, `blocking` does the same, and needs no tokio of yours:

```rust
use litedbmodel_runtime::blocking;

let users = blocking::run(&ctx, usersWithPosts())?;
let rows = blocking::wait(raw_query(&ctx, sql, &params))??; // any other async function of this crate
```

It works in every thread that may wait, `tokio::task::spawn_blocking` and `block_in_place` included. Called inside an
async task it returns an error that says what to do instead.

## Transactions

A write of generated code runs only in a transaction. Outside one it fails before any SQL is sent, with the `kind`
`write_outside_transaction`.

```rust
let id = transaction(&ctx, TxDialect::Postgres, &TransactionOptions::default(), |_| async {
    createUser(email.clone(), name.clone()).await?;
    Ok::<_, BehaviorError>(findUser(email.clone()).await?.map(|user| user.id))
}).await?;
```

- `Ok` commits, `Err` rolls back. A deadlock, a serialization failure or a broken connection runs the function again
  from the start, so that it must not change anything outside the database.
- Generated code inside takes part by itself. The argument is the context of the transaction, for statements of your
  own: `|tx| async move { raw_execute(&tx, sql, &params, true).await }`.
- A context of the same database takes part in the open transaction, also when it is the original `ctx`: a `transaction`
  inside another one joins it, and is committed or rolled back with it.
  A context with the name of another connection (`with_connection_name`) begins one of its own there.
- **Let a failed statement leave the transaction.** PostgreSQL undoes the whole transaction for any failed statement,
  unless that ran in a savepoint; MySQL for a deadlock, SQLite for `ON CONFLICT ROLLBACK`. When the function catches such a
  failure and returns `Ok`, nothing is saved, and `transaction` returns an error: `transaction_rolled_back`, or
  `retryable` after a deadlock, which runs the function again. On MySQL and SQLite a violated constraint undoes its
  statement alone, and may be caught.
- To commit something by itself, use another driver, or another task (`tokio::spawn`).
- The error may be `BehaviorError`, `SqlFailure`, `anyhow::Error`, `Box<dyn Error + Send + Sync>` or a type of your own:
  see `TxError` for the three conversions it needs. Its `source()` has to lead to the original error, or the transaction
  is never retried.

## In a web application

Make one context per request. After a commit, the reads of that context go to the writer for a while (5 seconds unless
you set another time), so that a request sees what it wrote; a context shared by all requests would send everybody's
reads there.

```rust
async fn sign_up(State(app): State<App>, Json(new): Json<NewUser>) -> Result<Json<Option<User>>, AppError> {
    let ctx = for_routing(app.routing.clone())?; // app.routing: Arc<RoutingConfig>
    let user = transaction(&ctx, TxDialect::Postgres, &TransactionOptions::default(), |_| async {
        createUser(new.email.clone(), new.name.clone()).await?;
        Ok::<_, AppError>(findUser(new.email.clone()).await?)
    }).await?;
    Ok(Json(user))
}
```

The same with threads:

```rust
let routing = blocking::wait(build_routing_config(setups, StickyOptions::default()))??;
for request in requests {
    let routing = routing.clone();
    std::thread::spawn(move || -> Result<Option<User>, BehaviorError> {
        let ctx = for_routing(routing)?; // per request, not per thread
        blocking::run(&ctx, findUser(request.email))
    });
}
```

## Failures

`sql_failure_of(&e)` finds the failure of the database in an error, with its `kind` and the violated `constraint` (see
"Database Failures" in the [README](../README.md)); `source()` leads on to the driver's own error.

```rust
match createUser(email, name).await {
    Err(e) if sql_failure_of(&e).is_some_and(|f| f.constraint == Some(ConstraintKind::Unique)) => Err(AppError::EmailTaken),
    other => other.map_err(Into::into),
}
```

`#[error(transparent)]` of `thiserror` hides the error it wraps from `source()`. Where you want its `kind`, wrap it with a
text of your own: `#[error("database error")] Database(#[from] BehaviorError)`.

A failure may hold values of the row. MySQL names them in the message (`Duplicate entry 'a@b.c' for key …`), which the
failure's text (`{}`) shows; PostgreSQL names them in the DETAIL of the driver's error, which `{:?}` and anyhow's `{:#}`
print with every `source()`. Log only the `kind` and the `constraint` where such values must not appear.

## Values

They are those of "Values in generated code" in the [README](../README.md). A `TIMESTAMPTZ` is the text the server
gives, with the offset of the session's time zone. When the server reports a time zone whose name is not in the time
zone database of this crate, the text names the same instant in UTC, with `+00`: the string is then another one than in
the other languages.

## What to know

- **Connections per tokio.** `max_pool` is the limit of one tokio runtime, so that a process opens up to `max_pool` × the
  number of its runtimes; `blocking` has one of its own, which counts too. Unless you set it, it is 16 for a driver made
  from a connection string, and 10 for one made from a `ConnectionConfig`. A connection answers
  only on the runtime that opened it. With one runtime, as in axum, it is the limit of the process. actix-web makes a
  runtime for each worker: with 8 workers up to 128 connections are opened, more than the 100 that PostgreSQL allows by
  default. Set `max_pool` to what the database may have, divided by the number of runtimes.
- **SQLite runs in the calling thread.** While a statement runs, or waits for another process to write (5 seconds at
  most), the other tasks of that thread wait too. Run long statements in `spawn_blocking`.
- **A dropped future.** When a timeout or a disconnected client drops a call, its connection is closed, and an open
  transaction is rolled back. The database still finishes the statement it is running, and keeps its locks until then.
  Whether a write outside a transaction or a `COMMIT` took effect is not known when it was dropped before the answer.
  When one statement alone is dropped inside a transaction (a `timeout` around it), PostgreSQL goes on, and the statement
  may have taken effect. On MySQL the transaction is lost: the next statement and the `COMMIT` fail.
  `query_timeout` limits the time of a statement: of every statement on PostgreSQL, only of reads on MySQL.
- **`tokio::task::unconstrained`.** Inside a task wrapped in it, `blocking` cannot tell that it is in an async task, and
  tokio panics for PostgreSQL and MySQL.
- **No TLS for PostgreSQL.** `sslmode=require` fails instead of connecting in plain text.
- **A changed table.** A prepared statement of a table whose columns changed since fails with
  `cached plan must not change result type` until its connection is closed. Restart the application after such a change.

## Statements of your own, and middleware

`raw_query(&ctx, sql, &params)` and `raw_execute(&ctx, sql, &params, write)` run SQL you wrote. They are not checked for a
transaction.

```rust
struct Slow;
impl SqlHook for Slow {
    async fn wrap(&self, sql: &str, params: &[Value], next: Next<'_>) -> Result<SeamResult, SqlFailure> {
        let started = Instant::now();
        let out = next.run(sql, params).await;
        log::info!("{:?} {sql}", started.elapsed());
        out
    }
}
use_middleware(&create_middleware(Some(Slow), None::<fn()>));
```

`next` can be called again, or not at all. A transaction whose `COMMIT` is not passed on is not committed: it is rolled
back, although `transaction` returns `Ok`. `with_middleware_scope(async { … })` limits a registration to a block.

## Tests

```
cargo test -p litedbmodel_runtime                      # SQLite
npm run docker:livedb:up && set -a && . ./livedb-gates.env && set +a
cargo test -p litedbmodel_runtime --features livedb    # and PostgreSQL, MySQL
cargo clippy --all-targets -- -D warnings
```
