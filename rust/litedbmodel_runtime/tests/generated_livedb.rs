//! Modules that `bc generate --lang rust-typed-native` wrote (`tests/native_calls/`), on PostgreSQL and MySQL.
//! `generated.rs` has those that need no server.
//!
//! Gated behind the `livedb` feature and `LITEDBMODEL_TX_ISOLATION=1`, like the other live rust suites.
#![cfg(feature = "livedb")]
#![allow(dead_code)] // each module declares more types than a test reads

#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/arrays.rs"]
mod arrays;
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/duplicate.rs"]
#[allow(clippy::type_complexity)]
mod duplicate;
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/limit.rs"]
mod limit;
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/siblings.rs"]
mod siblings;
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/single.rs"]
mod single;
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/tree.rs"]
mod tree;
mod common;
mod one_table;

use litedbmodel_runtime::{
    for_driver, for_routing, rt, transaction, with_ambient_context, ConnectionRegistry,
    ExecutionContext, LimitExceededError, MysqlDriver, PostgresDriver, ReaderWriterPools,
    RoutingConfig, SqlFailure, TransactionOptions, TxDialect, WriterStickyClock,
};
use one_table::{ddl, lists, one_table, send, sources};
use std::sync::Arc;

const GATE: &str = "LITEDBMODEL_TX_ISOLATION";

/// A schema of its own, dropped and made again.
async fn postgres(schema: &str) -> (ExecutionContext, Arc<PostgresDriver>) {
    common::require_live_db(GATE);
    let conn = format!(
        "{} options='-c search_path={schema}'",
        common::pg_conn_string()
    );
    let driver = Arc::new(PostgresDriver::connect(&conn).unwrap());
    let ctx = for_driver(driver.clone());
    ddl(
        &ctx,
        &[
            &format!("DROP SCHEMA IF EXISTS {schema} CASCADE"),
            &format!("CREATE SCHEMA {schema}"),
        ],
    )
    .await;
    (ctx, driver)
}

/// A cell of a type the driver does not read fails the statement, as one the server refuses does.
async fn unreadable_name(ctx: &ExecutionContext, failure: &str) {
    let e = with_ambient_context(ctx, one_table::lookup::find_unique("a@x")).await;
    let e = e.err().expect("a failure");
    let message = format!("operation 'n0' failed under 'fail' policy: {failure}");
    assert_eq!(
        (e.code.as_str(), e.message.as_str()),
        ("OP_FAILED", &*message)
    );
}

#[tokio::test]
async fn one_table_postgres() {
    let (ctx, _) = postgres("generated_rust_one").await;
    ddl(
        &ctx,
        &["CREATE TABLE users (id SERIAL PRIMARY KEY, email TEXT UNIQUE, name TEXT)"],
    )
    .await;
    one_table(&ctx, TxDialect::Postgres).await;

    let (ctx, _) = postgres("generated_rust_one").await;
    let table = "CREATE TABLE users (id INT, email TEXT, name BYTEA)";
    let row = "INSERT INTO users VALUES (1, 'a@x', 'A')";
    ddl(&ctx, &[table, row]).await;
    let failure = "postgres read col name: error deserializing column 2";
    unreadable_name(&ctx, failure).await;
    ddl(&ctx, &["DROP SCHEMA generated_rust_one CASCADE"]).await;
}

#[tokio::test]
async fn one_table_mysql() {
    common::require_live_db(GATE);
    let ctx = for_driver(Arc::new(
        MysqlDriver::connect(&common::mysql_url()).await.unwrap(),
    ));
    ddl(&ctx, &["DROP TABLE IF EXISTS users", "CREATE TABLE users (id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(64) UNIQUE, name TEXT)"]).await;
    one_table(&ctx, TxDialect::Mysql).await;
    let bytes = "ALTER TABLE users MODIFY name VARBINARY(8)";
    ddl(&ctx, &[bytes]).await;
    let failure = "mysql decode col name: error occurred while decoding column 2: mismatched types; Rust type `alloc::string::String` (as SQL type `VARCHAR`) is not compatible with SQL type `VARBINARY`";
    unreadable_name(&ctx, failure).await;
    ddl(&ctx, &["DROP TABLE users"]).await;
}

#[tokio::test]
async fn relations_postgres() {
    let (ctx, driver) = postgres("generated_rust_relations").await;
    ddl(
        &ctx,
        &[
            "CREATE TABLE users (id INT, name TEXT)",
            "CREATE TABLE posts (id INT, author_id INT, title TEXT)",
            "CREATE TABLE notes (id INT, author_id INT, title TEXT)",
            "CREATE TABLE comments (id INT, post_id INT, body TEXT)",
            "INSERT INTO users VALUES (1, 'A'), (2, NULL), (3, 'C')",
            "INSERT INTO posts VALUES (1, 1, 'p1'), (2, 1, 'p2'), (3, 2, 'p3'), (4, NULL, 'p4')",
            "INSERT INTO notes VALUES (1, 1, 'n1'), (2, 1, 'n2')",
            "INSERT INTO comments VALUES (1, 1, 'c1'), (2, 1, 'c2'), (3, 3, 'c3')",
        ],
    )
    .await;
    let tree = |users: &[tree::Profile]| {
        users
            .iter()
            .map(|u| {
                (
                    u.id,
                    u.posts
                        .iter()
                        .map(|p| (p.id, p.comments.iter().map(|c| c.id).collect()))
                        .collect(),
                )
            })
            .collect::<Vec<(i64, Vec<(i64, Vec<i64>)>)>>()
    };
    let want = vec![
        (1, vec![(1, vec![1, 2]), (2, vec![])]),
        (2, vec![(3, vec![3])]),
        (3, vec![]),
    ];
    assert_eq!(
        tree(
            &send(with_ambient_context(&ctx, tree::users_with_posts()))
                .await
                .unwrap()
        ),
        want
    );

    let all = send(with_ambient_context(&ctx, siblings::users_with_posts()))
        .await
        .unwrap();
    assert_eq!(
        all.iter()
            .map(|u| (
                u.posts.len(),
                u.notes.len(),
                u.latest_note.as_ref().map(|n| n.id)
            ))
            .collect::<Vec<_>>(),
        [(2, 2, Some(2)), (1, 0, None), (0, 0, None)]
    );

    // One parent, or none.
    let one = send(with_ambient_context(&ctx, single::user_with_posts(1)))
        .await
        .unwrap()
        .expect("a row");
    assert_eq!(
        (
            one.name.as_deref(),
            one.posts.iter().map(|p| p.id).collect::<Vec<_>>()
        ),
        (Some("A"), vec![1, 2])
    );
    assert!(with_ambient_context(&ctx, single::user_with_posts(3))
        .await
        .unwrap()
        .expect("a row")
        .posts
        .is_empty());
    assert!(with_ambient_context(&ctx, single::user_with_posts(9))
        .await
        .unwrap()
        .is_none());

    // A relation with a limit, on a database of its own name.
    let everywhere = for_routing(Arc::new(RoutingConfig {
        registry: ConnectionRegistry::from_default(ReaderWriterPools::single(driver.clone()))
            .add("analytics", ReaderWriterPools::single(driver))
            .build()
            .unwrap(),
        sticky: WriterStickyClock::disabled(),
    }))
    .unwrap();
    let limited = send(with_ambient_context(&everywhere, limit::users_with_posts()))
        .await
        .unwrap();
    assert_eq!(
        limited.iter().map(|u| u.posts.len()).collect::<Vec<_>>(),
        [2, 1, 0]
    );
    assert!(
        with_ambient_context(&ctx, limit::users_with_posts())
            .await
            .is_err(),
        "no database of that name"
    );
    ddl(
        &ctx,
        &["INSERT INTO posts SELECT g, 3, NULL FROM generate_series(10, 107) g"],
    )
    .await; // 101 with the three
    let e = with_ambient_context(&everywhere, limit::users_with_posts())
        .await
        .err()
        .unwrap();
    assert!(
        e.message
            .starts_with("operation 'n2' failed under 'fail' policy: "),
        "{}",
        e.message
    );
    assert!(
        sources(&e).iter().any(|s| s.is::<LimitExceededError>()),
        "{:?}",
        sources(&e)
    );
    ddl(&ctx, &["DELETE FROM posts WHERE id >= 10"]).await;

    // The same user twice: both get the posts.
    ddl(&ctx, &["INSERT INTO users VALUES (1, 'A again')"]).await;
    let twice = send(with_ambient_context(&ctx, duplicate::users_with_posts()))
        .await
        .unwrap();
    let of = |id| {
        twice
            .iter()
            .filter(|u| u.id == id)
            .map(|u| u.posts.iter().map(|p| p.comments.len()).collect::<Vec<_>>())
            .collect::<Vec<_>>()
    };
    assert_eq!(of(1), [[2, 0], [2, 0]]);

    // The statement of the last step fails: the step is named.
    ddl(&ctx, &["ALTER TABLE comments DROP COLUMN post_id"]).await;
    let e = with_ambient_context(&ctx, tree::users_with_posts())
        .await
        .err()
        .unwrap();
    assert!(
        e.message
            .starts_with("operation 'n4' failed under 'fail' policy: "),
        "{}",
        e.message
    );
    assert!(
        sources(&e).iter().any(|s| s.is::<SqlFailure>()) && sources(&e).len() > 2,
        "{:?}",
        sources(&e)
    );
    ddl(&ctx, &["DROP SCHEMA generated_rust_relations CASCADE"]).await;
}

#[tokio::test]
async fn arrays_postgres() {
    let (ctx, _) = postgres("generated_rust_arrays").await;
    ddl(&ctx, &[
        "CREATE TABLE users (id TEXT, name TEXT)",
        "CREATE TABLE posts (id INT, author_id TEXT, tags TEXT[], meta TEXT)",
        "INSERT INTO users VALUES ('a, \"b\"', 'A')",
        "INSERT INTO posts VALUES (1, 'a, \"b\"', '{x,\"y, z\",\"\"}', '{}'), (2, 'a, \"b\"', '{}', '{}')",
    ])
    .await;
    let users = send(with_ambient_context(&ctx, arrays::users_with_posts()))
        .await
        .unwrap();
    assert_eq!(
        users[0]
            .posts
            .iter()
            .map(|p| p.tags.clone())
            .collect::<Vec<_>>(),
        [vec!["x", "y, z", ""], vec![]]
    );
    ddl(&ctx, &["DROP SCHEMA generated_rust_arrays CASCADE"]).await;
}

#[tokio::test]
async fn lists_postgres() {
    let (ctx, _) = postgres("generated_rust_lists").await;
    lists(&ctx, TxDialect::Postgres).await;
    ddl(&ctx, &["DROP SCHEMA generated_rust_lists CASCADE"]).await;
}

#[tokio::test]
async fn lists_mysql() {
    common::require_live_db(GATE);
    let driver = MysqlDriver::connect(&common::mysql_url()).await.unwrap();
    lists(&for_driver(Arc::new(driver)), TxDialect::Mysql).await;
}

/// The message of a failure has the text the server received, whose placeholders are `$1`.
#[tokio::test]
async fn a_failure_shows_the_sql_postgres_received() {
    let (ctx, _) = postgres("generated_rust_sent").await;
    let (select, delete) = (
        "SELECT id FROM missing WHERE id = ?",
        "DELETE FROM missing WHERE id = ?",
    );
    let read = rt::query(select, rt::READ, &["id"], &[&1i64], |_| Ok(()));
    let read = with_ambient_context(&ctx, read).await.unwrap_err();
    let options = TransactionOptions::default();
    let write = transaction(&ctx, TxDialect::Postgres, &options, |_| async {
        rt::run(delete, rt::WRITE, &[&1i64]).await?;
        anyhow::Ok(())
    });
    let write = write.await.unwrap_err();
    let failed = "ERROR: relation \"missing\" does not exist (SQLSTATE 42P01)";
    assert_eq!(
        [read.to_string(), write.to_string()],
        [
            format!("postgres query [SELECT id FROM missing WHERE id = $1]: {failed}"),
            format!("postgres execute [DELETE FROM missing WHERE id = $1]: {failed}"),
        ]
    );
    ddl(&ctx, &["DROP SCHEMA generated_rust_sent CASCADE"]).await;
}
