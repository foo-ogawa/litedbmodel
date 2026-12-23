//! Modules that `bc generate --lang rust-typed-native` wrote, run as they are (`tests/native_calls/`): what they call
//! in `litedbmodel_runtime::rt` compiles, returns their rows, and fails the way they say.
//!
//! SQLite runs in every build; PostgreSQL and MySQL behind the `livedb` feature and `LITEDBMODEL_TX_ISOLATION=1`.
#![allow(dead_code)] // each module declares more types than a test reads

#[cfg(feature = "livedb")]
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/arrays.rs"]
mod arrays;
#[cfg(feature = "livedb")]
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/duplicate.rs"]
#[allow(clippy::type_complexity)]
mod duplicate;
#[cfg(feature = "livedb")]
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/limit.rs"]
mod limit;
#[cfg(feature = "livedb")]
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/siblings.rs"]
mod siblings;
#[cfg(feature = "livedb")]
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/single.rs"]
mod single;
#[cfg(feature = "livedb")]
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/tree.rs"]
mod tree;
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/batch.rs"]
mod batch;
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/composite.rs"]
mod composite;
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/create.rs"]
mod create;
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/fragments.rs"]
mod fragments;
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/lookup.rs"]
mod lookup;
#[rustfmt::skip] // as bc wrote it
#[path = "native_calls/required.rs"]
mod required;

use litedbmodel_runtime::{
    for_driver, raw_execute, rt, sql_failure_of, transaction, with_ambient_context, BehaviorError,
    ConstraintKind, ExecutionContext, RowCountError, SqlFailure, SqliteDriver, TransactionOptions,
    TxDialect,
};
use std::error::Error;
use std::sync::Arc;

async fn ddl(ctx: &ExecutionContext, statements: &[&str]) {
    for sql in statements {
        raw_execute(ctx, sql, &[], true)
            .await
            .unwrap_or_else(|e| panic!("{sql}: {}", e.message));
    }
}
async fn sqlite(statements: &[&str]) -> ExecutionContext {
    let ctx = for_driver(Arc::new(SqliteDriver::in_memory(&[]).unwrap()));
    ddl(&ctx, statements).await;
    ctx
}
/// The errors behind `e`, the outermost first.
fn sources(e: &BehaviorError) -> Vec<&(dyn Error + 'static)> {
    std::iter::successors(e.source(), |e| <dyn Error>::source(*e)).collect()
}
/// A future of generated code moves between threads.
fn send<T: Send>(future: T) -> T {
    future
}

/// The reads and writes of one table, on every database: `users (id, email UNIQUE, name)`, empty.
async fn one_table(ctx: &ExecutionContext, dialect: TxDialect) {
    let refused = with_ambient_context(ctx, create::create("a@x".into(), None))
        .await
        .err()
        .expect("a write outside a transaction");
    assert_eq!(
        sql_failure_of(&refused).unwrap().kind,
        "write_outside_transaction"
    );

    let options = TransactionOptions::default();
    let changes = send(transaction(ctx, dialect, &options, |_| async {
        create::create("a@x".into(), Some("A".into())).await?;
        Ok::<_, BehaviorError>(create::create("b@x".into(), None).await?.changes)
    }));
    assert_eq!(changes.await.unwrap(), 1);

    let found = with_ambient_context(ctx, lookup::findUnique("a@x".into()))
        .await
        .unwrap()
        .expect("a row");
    assert_eq!(
        (found.email.as_deref(), found.name.as_deref()),
        (Some("a@x"), Some("A"))
    );
    assert!(
        with_ambient_context(ctx, lookup::findUnique("nobody".into()))
            .await
            .unwrap()
            .is_none()
    );
    let found = with_ambient_context(ctx, required::findRequired("b@x".into()))
        .await
        .unwrap();
    assert_eq!((found.email.as_deref(), found.name), (Some("b@x"), None));

    // A row that has to be there, and is not: the count is the source, and nothing of a database.
    let e = with_ambient_context(ctx, required::findRequired("nobody".into()))
        .await
        .err()
        .unwrap();
    assert_eq!(e.code, "OP_FAILED");
    assert!(
        e.message
            .starts_with("operation 'n0' failed under 'fail' policy: "),
        "{}",
        e.message
    );
    assert!(sources(&e).iter().any(|s| s.is::<RowCountError>()));
    assert!(sql_failure_of(&e).is_none());

    // A violated constraint: from the generated error to the driver's own.
    let e = transaction(ctx, dialect, &options, |_| {
        create::create("a@x".into(), None)
    })
    .await
    .err()
    .unwrap();
    assert_eq!(e.code, "OP_FAILED");
    assert!(
        e.message
            .starts_with("operation 'n0' failed under 'fail' policy: "),
        "{}",
        e.message
    );
    assert_eq!(
        sql_failure_of(&e).unwrap().constraint,
        Some(ConstraintKind::Unique)
    );
    let sources = sources(&e);
    assert!(
        sources[0].is::<rt::Failure>() && sources[1].is::<SqlFailure>() && sources.len() > 2,
        "{sources:?}"
    );

    // A function that opens a transaction on the context it holds takes part in its caller's: what it wrote goes with it.
    let sign_up = |email: &'static str| {
        transaction(ctx, dialect, &options, move |_| {
            create::create(email.into(), None)
        })
    };
    let undone = transaction(ctx, dialect, &options, |_| async {
        sign_up("c@x").await?;
        with_ambient_context(ctx, create::create("d@x".into(), None)).await?;
        assert!(with_ambient_context(ctx, lookup::findUnique("c@x".into()))
            .await?
            .is_some());
        Err::<(), _>(BehaviorError::new("UNDO", ""))
    });
    assert_eq!(undone.await.unwrap_err().code, "UNDO");
    for email in ["c@x", "d@x"] {
        assert!(
            with_ambient_context(ctx, lookup::findUnique(email.into()))
                .await
                .unwrap()
                .is_none(),
            "{email}"
        );
    }
}

// @verifies FR-504
#[tokio::test]
async fn one_table_sqlite() {
    let ctx =
        sqlite(&["CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT)"])
            .await;
    one_table(&ctx, TxDialect::Sqlite).await;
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

#[cfg(feature = "livedb")]
mod common;

#[cfg(feature = "livedb")]
mod live {

    use super::*;
    use litedbmodel_runtime::{
        for_routing, ConnectionRegistry, LimitExceededError, MysqlDriver, PostgresDriver,
        ReaderWriterPools, RoutingConfig, WriterStickyClock,
    };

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

    #[tokio::test]
    async fn one_table_postgres() {
        let (ctx, _) = postgres("generated_rust_one").await;
        ddl(
            &ctx,
            &["CREATE TABLE users (id SERIAL PRIMARY KEY, email TEXT UNIQUE, name TEXT)"],
        )
        .await;
        one_table(&ctx, TxDialect::Postgres).await;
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
        ddl(&ctx, &["DROP TABLE users"]).await;
    }

    #[tokio::test]
    async fn relations_postgres() {
        let (ctx, driver) = postgres("generated_rust_relations").await;
        ddl(&ctx, &[
            "CREATE TABLE users (id INT, name TEXT)",
            "CREATE TABLE posts (id INT, author_id INT, title TEXT)",
            "CREATE TABLE notes (id INT, author_id INT, title TEXT)",
            "CREATE TABLE comments (id INT, post_id INT, body TEXT)",
            "INSERT INTO users VALUES (1, 'A'), (2, NULL), (3, 'C')",
            "INSERT INTO posts VALUES (1, 1, 'p1'), (2, 1, 'p2'), (3, 2, 'p3'), (4, NULL, 'p4')",
            "INSERT INTO notes VALUES (1, 1, 'n1'), (2, 1, 'n2')",
            "INSERT INTO comments VALUES (1, 1, 'c1'), (2, 1, 'c2'), (3, 3, 'c3')",
        ])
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
                &send(with_ambient_context(&ctx, tree::usersWithPosts()))
                    .await
                    .unwrap()
            ),
            want
        );

        let all = send(with_ambient_context(&ctx, siblings::usersWithPosts()))
            .await
            .unwrap();
        assert_eq!(
            all.iter()
                .map(|u| (
                    u.posts.len(),
                    u.notes.len(),
                    u.latestNote.as_ref().map(|n| n.id)
                ))
                .collect::<Vec<_>>(),
            [(2, 2, Some(2)), (1, 0, None), (0, 0, None)]
        );

        // One parent, or none.
        let one = send(with_ambient_context(&ctx, single::userWithPosts(1)))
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
        assert!(with_ambient_context(&ctx, single::userWithPosts(3))
            .await
            .unwrap()
            .expect("a row")
            .posts
            .is_empty());
        assert!(with_ambient_context(&ctx, single::userWithPosts(9))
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
        let limited = send(with_ambient_context(&everywhere, limit::usersWithPosts()))
            .await
            .unwrap();
        assert_eq!(
            limited.iter().map(|u| u.posts.len()).collect::<Vec<_>>(),
            [2, 1, 0]
        );
        assert!(
            with_ambient_context(&ctx, limit::usersWithPosts())
                .await
                .is_err(),
            "no database of that name"
        );
        ddl(
            &ctx,
            &["INSERT INTO posts SELECT g, 3, NULL FROM generate_series(10, 107) g"],
        )
        .await; // 101 with the three
        let e = with_ambient_context(&everywhere, limit::usersWithPosts())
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
        let twice = send(with_ambient_context(&ctx, duplicate::usersWithPosts()))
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
        let e = with_ambient_context(&ctx, tree::usersWithPosts())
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
        let users = send(with_ambient_context(&ctx, arrays::usersWithPosts()))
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
}
