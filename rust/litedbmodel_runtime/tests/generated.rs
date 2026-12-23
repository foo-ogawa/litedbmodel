//! Modules that `bc generate --lang rust-typed-native` wrote, run as they are (`tests/native_calls/`): what they call
//! in `litedbmodel_runtime::rt` compiles, returns their rows, and fails the way they say.
//!
//! On SQLite; `generated_livedb.rs` does it on PostgreSQL and MySQL.
#![allow(dead_code)] // each module declares more types than a test reads

#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/batch.rs"]
mod batch;
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/composite.rs"]
mod composite;
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/fragments.rs"]
mod fragments;
mod one_table;

use litedbmodel_runtime::{
    for_driver, rt, sql_failure_of, with_ambient_context, ExecutionContext, SqliteDriver, TxDialect,
};
use one_table::{ddl, lists, lookup, one_table, send};
use std::error::Error;
use std::sync::Arc;

async fn sqlite(statements: &[&str]) -> ExecutionContext {
    let ctx = for_driver(Arc::new(SqliteDriver::in_memory(&[]).unwrap()));
    ddl(&ctx, statements).await;
    ctx
}

// @verifies FR-504
#[tokio::test]
async fn one_table_sqlite() {
    let ctx =
        sqlite(&["CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT)"])
            .await;
    one_table(&ctx, TxDialect::Sqlite).await;
}

#[tokio::test]
async fn lists_sqlite() {
    lists(&sqlite(&[]).await, TxDialect::Sqlite).await;
}

/// A column of another type is the failure of the read, not of the statement: no step is named, and nothing is behind it.
#[tokio::test]
async fn a_column_of_another_type_is_not_a_failed_statement() {
    let ctx = sqlite(&[
        "CREATE TABLE users (id, email, name)",
        "INSERT INTO users VALUES ('one', 'a@x', NULL)",
    ])
    .await;
    let e = with_ambient_context(&ctx, lookup::findUnique("a@x".into()))
        .await
        .err()
        .unwrap();
    assert_ne!(e.code, "OP_FAILED");
    assert!(e.message.contains("id"), "{}", e.message);
    assert!(e.source().is_none());
}

#[tokio::test]
async fn optional_conditions_sqlite() {
    let ctx = sqlite(&[
        "CREATE TABLE posts (id INTEGER PRIMARY KEY, author_id INT, title TEXT)",
        "INSERT INTO posts VALUES (1, 1, 'x'), (2, 1, 'y'), (3, 2, 'x')",
    ])
    .await;
    for (author, title, want) in [
        (None, None, vec![1, 2, 3]),
        (Some(1), None, vec![1, 2]),
        (None, Some("x"), vec![1, 3]),
        (Some(1), Some("x"), vec![1]),
    ] {
        let rows = send(with_ambient_context(
            &ctx,
            fragments::feed(author, title.map(str::to_string)),
        ))
        .await
        .unwrap();
        assert_eq!(
            rows.iter().map(|r| r.id).collect::<Vec<_>>(),
            want,
            "{author:?} {title:?}"
        );
    }
}

/// A list of records goes to the statement as one JSON text, in the order the type declares.
#[tokio::test]
async fn a_list_of_records_sqlite() {
    let ctx = sqlite(&["CREATE TABLE batch (j)", "CREATE TABLE users (j)"]).await;
    let user = |user_id, name: Option<&str>, active| batch::NewUser {
        user_id,
        email: format!("\"{user_id}\"@x"),
        name: name.map(str::to_string),
        active,
    };
    // `batch(?)` is a function of the sample's database; here the statement only has to fail after its value was made.
    let made = with_ambient_context(&ctx, batch::create(vec![user(1, Some("A"), Some(true))]))
        .await
        .err()
        .unwrap();
    assert_eq!(
        sql_failure_of(&made).unwrap().kind,
        "write_outside_transaction"
    );
    let text = rt::json_rows(
        &[user(1, Some("Ä\n"), Some(true)), user(-2, None, None)],
        |w, r| {
            w.int("user_id", r.user_id);
            w.text("email", &r.email);
            w.opt_text("name", r.name.as_deref());
            w.opt_bool("active", r.active);
        },
    );
    assert_eq!(
        text,
        r#"[{"user_id":1,"email":"\"1\"@x","name":"Ä\n","active":true},{"user_id":-2,"email":"\"-2\"@x","name":null,"active":null}]"#
    );
}

/// The key of two columns: the parents without one get no child, and those that share one get the same.
#[tokio::test]
async fn a_key_of_two_columns_sqlite() {
    let ctx = sqlite(&[
        "CREATE TABLE posts (id INTEGER PRIMARY KEY, tenant_id INT, author_id INT)",
        "INSERT INTO posts VALUES (1, 1, 7), (2, 2, 7), (3, 1, 7), (4, 1, NULL), (5, 1, 9)",
        // The sample compares the elements of the JSON as text.
        "CREATE TABLE people (id INT, tenant_id INT, name TEXT)",
        "INSERT INTO people VALUES (7, 1, 'one'), (7, 2, 'two')",
        "CREATE VIEW users AS SELECT CAST(id AS INT) AS id, CAST(tenant_id AS INT) AS tenant_id, name FROM people",
    ])
    .await;
    let rows = send(with_ambient_context(&ctx, composite::withAuthors()))
        .await
        .unwrap();
    assert_eq!(
        rows.iter().map(|r| r.id).collect::<Vec<_>>(),
        [1, 2, 3, 4, 5]
    );
    assert!(rows[3].author.is_none() && rows[4].author.is_none());
}
