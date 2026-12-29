# litedbmodel_runtime (Rust)

<!--@embedoc:explanation id="DOC-72"-->
The Rust runtime of litedbmodel: the crate that the code `generateBehaviors` makes from your models calls.

```bash
cargo add litedbmodel_runtime --features livedb
```

The `livedb` feature has the PostgreSQL and MySQL drivers. API reference: [docs/api/rust](../docs/api/rust/README.md).
<!--@embedoc:end-->

## Usage

<!--@embedoc:explanation id="DOC-73"-->
Generate the module from your repository class with [`generateBehaviors`](https://github.com/foo-ogawa/litedbmodel/blob/main/docs/api/functions/generateBehaviors.md) (`lang: 'rust'`).
The examples below call the module generated from the benchmark model (a `benchmark_users` table), here named
`repo`.
For the class in [Generate code from your models](https://github.com/foo-ogawa/litedbmodel/blob/main/README.md#generate-code-from-your-models), the function is `user_repo::withPosts(id)`.
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="rust/litedbmodel_runtime/tests/examples.rs" region="readme-imports" lang="rust"-->
```rust
use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{DBConfig, DBConfigOptions, DBModel, TransactionOptions};
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-74"-->
Configure the database once, at start-up ([`DBModel::set_config`](../docs/api/rust/classes/DBModel.md)). `set_config` needs the `livedb`
feature, also for SQLite:
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="rust/litedbmodel_runtime/tests/examples.rs" region="readme-config" lang="rust"-->
```rust
// once, at start-up (PostgreSQL unless `driver` says `Mysql`)
DBModel::set_config(
    DBConfig {
        host: Some(host),
        port: Some(port),
        database,
        user: Some(user),
        password: Some(password),
        max: Some(10),
        ..DBConfig::default()
    },
    DBConfigOptions::default(),
)
.expect("database configuration");
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-75"-->
MySQL's TLS and public key settings are `DBConfig::mysql` (a `MysqlOptions`: `ssl`, `server_public_key`,
`allow_public_key_retrieval`; see "TLS" in the [usage guide](../docs/usage.md#connecting)). PostgreSQL's TLS is
`DBConfig::postgres` (a `PostgresOptions`). Without `ssl` a connection is not encrypted.

To run generated calls on a connection you opened yourself, implement `UserConnection` for it (how your client runs a
statement and reads its rows) and call them in `with_connection(&connection, || ...)`. It is not closed and its settings
are not changed. In a transaction you began on it (`UserConnection::in_transaction`), a call is part of that
transaction, and `DBModel::transaction` fails.

SQL runs inside a request scope: one connection per pool for a unit of work. Outside one, a call fails. A batch
job or a queue worker opens the scope with `middleware::Middleware::run` (not the `Middleware` trait at the crate root).
A write runs inside a transaction:
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="rust/litedbmodel_runtime/tests/examples.rs" region="readme-run" lang="rust"-->
```rust
// a batch job or a queue worker: one connection scope for the whole unit of work
let user = Middleware::run(|| {
    // a write runs inside a transaction: COMMIT on `Ok`, ROLLBACK on `Err`
    DBModel::transaction(
        || repo::create("ann@example.com".into(), "Ann".into()),
        TransactionOptions::default(),
    )?;
    repo::findUnique("ann@example.com".into())
});
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-76"-->
`DBModel::transaction` commits on `Ok` and rolls back on `Err`. When a statement in it fails and the database rolls
the transaction back, the call fails even if the closure goes on (a failure of kind `transaction_rolled_back`):
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="rust/litedbmodel_runtime/tests/examples.rs" region="readme-transaction" lang="rust"-->
```rust
// a transaction is a connection scope of its own
let renamed = DBModel::transaction(
    || {
        let user = repo::findUnique("ann@example.com".into())?.expect("the user");
        repo::update(user.id, "Anne".into())
    },
    TransactionOptions::default(),
);
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-77"-->
Each web request is wrapped in one scope of its own, in one of two ways: wrap the whole request once, not in parts. SQL
outside a scope fails. Both ways use `litedbmodel_runtime::web::blocking`, so enable the `web` feature.

1. An axum (tower) server adds `.layer(LiteDBModelLayer::new())` when it builds the router: the
   layer opens a scope for each request it is given and closes it at its end, and the handler calls the generated functions
   inside `litedbmodel_runtime::web::blocking` ([`LiteDBModelLayer`](../docs/api/rust/classes/LiteDBModelLayer.md)).
2. Without the layer, in another framework or where the application decides what the scope holds, the handler wraps the work
   of the request itself: `blocking(move || Middleware::run(|| …))`.

The first way in axum:
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="rust/litedbmodel_runtime/tests/doc_examples.rs" block_start="fn app" block_end="^    }" lang="rust"-->
```rust
fn app() -> Router {
    Router::new()
        .route("/users/{id}", get(show))
        .layer(LiteDBModelLayer::new()) // a scope for each request
}
```
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="rust/litedbmodel_runtime/tests/doc_examples.rs" block_start="async fn show" block_end="^    }" lang="rust"-->
```rust
async fn show(Path(id): Path<i64>) -> String {
    blocking(move || find_user(id)).await.unwrap()
}
```
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-78"-->
A [`Row`](../docs/api/rust/classes/Row.md), the value of one result row, reads its columns by type:
<!--@embedoc:end-->

<!--@embedoc:code_snippet file="rust/litedbmodel_runtime/tests/doc_examples.rs" block_start="fn a_row_reads_its_columns_by_type" block_end="^}" lang="rust"-->
```rust
fn a_row_reads_its_columns_by_type() -> Result<(), SqlFailure> {
    let row = Row::new([("id", Value::Int(1)), ("name", Value::Null)]);
    let id: i64 = row.get("id")?;
    let name: Option<String> = row.get("name")?;
    assert_eq!((id, name), (1, None));
    Ok(())
}
```
<!--@embedoc:end-->
