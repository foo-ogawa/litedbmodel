//! A row is read by column name: a table's column order, and a column the declared row does not have, change
//! nothing. Runs the generated hand-written `SELECT *` reads (`conformance/select-star.ts`).

use litedbmodel_runtime::with_ambient_context;
use litedbmodel_runtime::{for_driver, SqliteDriver};

#[path = "../../livedb_runner/src/gen/sqlite.rs"]
#[allow(non_camel_case_types, clippy::all)] // generated; linted as in livedb_runner (main.rs)
#[rustfmt::skip]
mod behaviors;

#[path = "gen/select_star.rs"]
#[rustfmt::skip]
mod select_star;

// @verifies GEN-14, GEN-14-01
#[test]
fn select_star_reads_rows_by_column_name() {
    let driver = SqliteDriver::in_memory(
        &[
            "CREATE TABLE accounts_reversed (name TEXT, email TEXT, id INTEGER)",
            "INSERT INTO accounts_reversed VALUES ('n1', 'e1', 1), (NULL, 'e2', 2)",
            "CREATE TABLE accounts_extra (id INTEGER, email TEXT, name TEXT, note TEXT)",
            "INSERT INTO accounts_extra VALUES (1, 'e1', 'n1', 'x'), (2, 'e2', NULL, 'y')",
            "CREATE TABLE flags (id INTEGER, active BOOLEAN, price DECIMAL(12,2))",
            "INSERT INTO flags VALUES (1, 1, 500), (2, 0, 0.1), (3, NULL, 0.0000001), (4, 1, 1234567890.12), (5, 0, NULL)",
        ]
        .map(String::from),
    )
    .expect("open in-memory sqlite");
    let ctx = for_driver(&driver);
    let want = [
        (1, Some("e1".to_string()), Some("n1".to_string())),
        (2, Some("e2".to_string()), None),
    ];
    for read in [select_star::reversed, select_star::extra] {
        let rows = with_ambient_context(&ctx, read).unwrap_or_else(|e| panic!("{}", e.message));
        let got: Vec<_> = rows.into_iter().map(|r| (r.id, r.email, r.name)).collect();
        assert_eq!(got, want);
    }
    // `cast`: a BOOLEAN and a DECIMAL column read as declared.
    let flags = with_ambient_context(&ctx, select_star::declared)
        .unwrap_or_else(|e| panic!("{}", e.message));
    let got: Vec<_> = flags
        .iter()
        .map(|f| (f.active, f.price.as_deref()))
        .collect();
    assert_eq!(
        got,
        [
            (Some(true), Some("500")),
            (Some(false), Some("0.1")),
            (None, Some("0.0000001")),
            (Some(true), Some("1234567890.12")),
            (Some(false), None),
        ]
    );
}

// @verifies FR-010-01
#[test]
fn a_find_and_its_relation_return_the_declared_structs_sqlite() {
    let driver = SqliteDriver::in_memory(
        &[
            "CREATE TABLE conf_users (id INTEGER PRIMARY KEY, name TEXT, post_count INTEGER)",
            "INSERT INTO conf_users VALUES (7, 'Ann', 1)",
            "CREATE TABLE conf_posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT, status TEXT, created_at TEXT)",
            "INSERT INTO conf_posts VALUES (3, 7, 'first', NULL, '2026-02-01')",
        ]
        .map(String::from),
    )
    .expect("open in-memory sqlite");
    let ctx = for_driver(&driver);
    // The models and their columns: ConfPostModel / ConfUserModel of conformance/declarations.ts.
    let posts: Vec<behaviors::ConfPost> = with_ambient_context(&ctx, || behaviors::posts(7))
        .unwrap_or_else(|e| panic!("{}", e.message));
    assert_eq!(posts.len(), 1);
    let post: &behaviors::ConfPost = &posts[0];
    assert_eq!((post.id, post.author_id), (3, Some(7)));
    assert_eq!(post.title.as_deref(), Some("first"));
    assert_eq!(post.status, None);
    assert_eq!(post.created_at.as_deref(), Some("2026-02-01"));

    let loaded: Vec<behaviors::ConfPost> = with_ambient_context(&ctx, behaviors::postsWithAuthor)
        .unwrap_or_else(|e| panic!("{}", e.message));
    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0].id, 3);
    let author: &behaviors::ConfUser = with_ambient_context(&ctx, || loaded[0].author())
        .unwrap_or_else(|e| panic!("{}", e.message))
        .expect("the author");
    assert_eq!((author.id, author.post_count), (7, Some(1)));
    assert_eq!(author.name.as_deref(), Some("Ann"));

    // What a row shares with others is no part of its value.
    assert!(!format!("{:?}", loaded[0]).contains("_row"));
    let id_alone = behaviors::ConfPost {
        id: 3,
        ..Default::default()
    };
    let read = with_ambient_context(&ctx, || behaviors::posts(7))
        .unwrap_or_else(|e| panic!("{}", e.message));
    assert_eq!(read[0], loaded[0]);
    assert_ne!(id_alone, loaded[0]);
    // One the application made reads a relation for itself, by its own key.
    let made = behaviors::ConfPost {
        author_id: Some(7),
        ..Default::default()
    };
    let author = with_ambient_context(&ctx, || made.author().map(|a| a.map(|a| a.id)));
    assert_eq!(author.unwrap_or_else(|e| panic!("{}", e.message)), Some(7));
}

/// CHANGELOG.md@a93f47ca lines 505-507: a value of another type than the declared one is the failure TYPE_MISMATCH. `id` is
/// declared an integer, and the row holds a text.
// @verifies COL-8-1
#[test]
fn a_value_of_another_type_is_a_type_mismatch() {
    let driver = SqliteDriver::in_memory(
        &[
            "CREATE TABLE conf_posts (id, author_id INTEGER, title TEXT, status TEXT, created_at TEXT)",
            "INSERT INTO conf_posts VALUES ('abc', 7, 'first', NULL, '2026-02-01')",
        ]
        .map(String::from),
    )
    .expect("open in-memory sqlite");
    let failure = with_ambient_context(&for_driver(&driver), || behaviors::posts(7))
        .map(|_| ())
        .expect_err("a text is not an integer");
    assert_eq!(failure.code(), "TYPE_MISMATCH");
    assert_eq!(failure.detail.and_then(|d| d.field).as_deref(), Some("id"));
}
