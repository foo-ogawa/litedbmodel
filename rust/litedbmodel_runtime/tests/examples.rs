//! The examples of rust/README.md (the `readme-*` regions are inserted there by `npm run docs`): the
//! application's entry points, called on the module generated from the benchmark model, on live
//! PostgreSQL. Gated like the other live suites (`LITEDBMODEL_LIVEDB`):
//!   LITEDBMODEL_LIVEDB=1 cargo test -p litedbmodel_runtime --features livedb --test examples

#![cfg(feature = "livedb")]

// #region readme-imports
use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{DBConfig, DBConfigOptions, DBModel, TransactionOptions};
// #endregion
use litedbmodel_runtime::internal::ExecDdl;
use litedbmodel_runtime::{BehaviorError, PostgresDriver};

#[path = "../../orm_bench/src/gen/postgres.rs"]
#[allow(clippy::all)] // generated; linted as in orm_bench (gen/mod.rs)
mod repo;

// generated from the class of the README
#[path = "user_repo/user_repo.rs"]
#[allow(clippy::all)]
mod user_repo;

mod common;

// @implements CONF-1, TX-10, REQ-1
const GATE: &str = "LITEDBMODEL_LIVEDB";
/// A database of its own, so that the table does not collide with the other suites'.
// @implements CONF-1, TX-10, REQ-1
const DATABASE: &str = "lm_examples_rust";

/// The names, read through another connection.
// @implements CONF-1, TX-10, REQ-1
fn names(driver: &PostgresDriver) -> Vec<String> {
    use litedbmodel_runtime::internal::WireValue;
    use litedbmodel_runtime::Driver;
    let rows = driver
        .prepare("SELECT name FROM benchmark_users ORDER BY id")
        .all(&[])
        .expect("read");
    rows.iter()
        .map(|row| match row {
            WireValue::Row(row) => match &row.entries[0].1 {
                WireValue::Str(name) => name.to_string(),
                _ => panic!("name cell"),
            },
            _ => panic!("name row"),
        })
        .collect()
}

// @verifies CONF-1, TX-10, REQ-1, TX-9, REL-8
#[test]
fn the_readme_examples_on_postgres() {
    common::require_live_db(GATE);
    let admin = PostgresDriver::connect(&common::pg_conn_string()).expect("pg connect");
    admin
        .exec_ddl(&[
            format!("DROP DATABASE IF EXISTS {DATABASE} WITH (FORCE)"),
            format!("CREATE DATABASE {DATABASE}"),
        ])
        .expect("database");
    let host = common::env("TEST_DB_HOST", "localhost");
    let port: u16 = common::env("TEST_DB_PORT", "5433").parse().expect("port");
    let user = common::env("TEST_DB_USER", "testuser");
    let password = common::env("TEST_DB_PASSWORD", "testpass");
    let database = DATABASE.to_string();
    let other = PostgresDriver::connect(&format!(
        "host={host} port={port} user={user} password={password} dbname={database}"
    ))
    .expect("pg connect");
    other
        .exec_ddl(&["CREATE TABLE benchmark_users (id SERIAL PRIMARY KEY, email VARCHAR(255) NOT NULL UNIQUE, name VARCHAR(255))".to_string()])
        .expect("table");

    // #region readme-config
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
    // #endregion

    // #region readme-run
    // a batch job or a queue worker: one connection scope for the whole unit of work
    let user = Middleware::run(|| {
        // a write runs inside a transaction: COMMIT on `Ok`, ROLLBACK on `Err`
        DBModel::transaction(
            || repo::create("ann@example.com".into(), "Ann".into()),
            TransactionOptions::default(),
        )?;
        repo::findUnique("ann@example.com".into())
    });
    // #endregion
    let user = user.expect("run").expect("found");
    assert_eq!(user.name.as_deref(), Some("Ann"));
    assert_eq!(names(&other), ["Ann"]);

    // the tables of the class of the README
    other
        .exec_ddl(&[
            "CREATE TABLE users (id BIGINT PRIMARY KEY, name TEXT)".to_string(),
            "CREATE TABLE posts (id BIGINT PRIMARY KEY, author_id BIGINT, title TEXT)".to_string(),
            "INSERT INTO users VALUES (1, 'Alice')".to_string(),
            "INSERT INTO posts VALUES (1, 1, 'First'), (2, 1, 'Second'), (3, 2, 'Other')"
                .to_string(),
        ])
        .expect("tables");
    let titles = Middleware::run(|| {
        let mut titles = Vec::new();
        // #region readme-relation
        if let Some(user) = user_repo::withPosts(1)? {
            for post in user.posts()? {
                titles.push(post.title.clone());
            }
        }
        // #endregion
        Ok::<_, BehaviorError>(titles)
    });
    assert_eq!(
        titles.expect("run"),
        [Some("First".to_string()), Some("Second".to_string())]
    );

    // #region readme-transaction
    // a transaction is a connection scope of its own
    let renamed = DBModel::transaction(
        || {
            let user = repo::findUnique("ann@example.com".into())?.expect("the user");
            repo::update(user.id, "Anne".into())
        },
        TransactionOptions::default(),
    );
    // #endregion
    renamed.expect("commit");
    assert_eq!(names(&other), ["Anne"]);

    let failed: Result<(), BehaviorError> = DBModel::transaction(
        || {
            repo::update(1, "Bob".into())?;
            Err(BehaviorError::new("CANCEL", "cancel"))
        },
        TransactionOptions::default(),
    );
    assert_eq!(failed.expect_err("rolled back").code, "CANCEL");
    assert_eq!(names(&other), ["Anne"]);

    // SQL outside a scope fails
    let outside = repo::findUnique("ann@example.com".into()).err();
    assert!(outside
        .expect("no scope")
        .message
        .contains("Middleware::run"));

    admin
        .exec_ddl(&[format!("DROP DATABASE {DATABASE} WITH (FORCE)")])
        .expect("drop database");
}
