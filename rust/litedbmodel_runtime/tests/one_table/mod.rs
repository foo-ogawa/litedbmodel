//! The reads and writes of one table with generated modules, for every database, and what the tests of generated
//! modules share.

#[rustfmt::skip] // as bc wrote it
#[path = "../native_calls/create.rs"]
mod create;
#[rustfmt::skip] // as bc wrote it
#[path = "../native_calls/lookup.rs"]
pub mod lookup;
#[rustfmt::skip] // as bc wrote it
#[path = "../native_calls/required.rs"]
mod required;

use litedbmodel_runtime::{
    raw_execute, rt, sql_failure_of, transaction, with_ambient_context, BehaviorError,
    ConstraintKind, ExecutionContext, RowCountError, SqlFailure, TransactionOptions, TxDialect,
};
use std::error::Error;

pub async fn ddl(ctx: &ExecutionContext, statements: &[&str]) {
    for sql in statements {
        raw_execute(ctx, sql, &[], true)
            .await
            .unwrap_or_else(|e| panic!("{sql}: {}", e.message));
    }
}
/// The errors behind `e`, the outermost first.
pub fn sources(e: &BehaviorError) -> Vec<&(dyn Error + 'static)> {
    std::iter::successors(e.source(), |e| <dyn Error>::source(*e)).collect()
}
/// A future of generated code moves between threads.
pub fn send<T: Send>(future: T) -> T {
    future
}

/// The reads and writes of one table, on every database: `users (id, email UNIQUE, name)`, empty.
pub async fn one_table(ctx: &ExecutionContext, dialect: TxDialect) {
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

/// The rows of `lists` whose `column` is in `list`, by the statement that each database gets for a condition of a list.
async fn in_list(
    ctx: &ExecutionContext,
    dialect: TxDialect,
    column: &str,
    list: &dyn rt::Param,
) -> Vec<i64> {
    let (read, value) = match column {
        "t" => ("JSON", "JSON_UNQUOTE(v)"),
        "f" => ("DOUBLE", "v"),
        _ => ("DECIMAL(65,30)", "v"),
    };
    let sql = match dialect {
        TxDialect::Postgres => format!("SELECT id FROM lists WHERE {column} = ANY(?) ORDER BY id"),
        TxDialect::Mysql => format!("SELECT id FROM lists WHERE {column} IN (SELECT {value} FROM JSON_TABLE(?, '$[*]' COLUMNS(v {read} PATH '$')) jt) ORDER BY id"),
        _ => format!("SELECT id FROM lists WHERE {column} IN (SELECT value FROM json_each(?)) ORDER BY id"),
    };
    let mut ids = vec![];
    with_ambient_context(
        ctx,
        rt::query(&sql, &rt::READ, &["id"], &[list], |row| {
            ids.push(row.int(0, "lists", "id")?);
            Ok(())
        }),
    )
    .await
    .unwrap()
    .unwrap();
    ids
}
/// A list of constants is an array in what bc writes. It finds the rows that a `Vec` finds.
async fn both<T: rt::Key + Clone, const N: usize>(
    ctx: &ExecutionContext,
    dialect: TxDialect,
    column: &str,
    list: [T; N],
    want: &[i64],
) {
    assert_eq!(
        in_list(ctx, dialect, column, &list).await,
        want,
        "{dialect:?} {column}, an array of {N}"
    );
    assert_eq!(
        in_list(ctx, dialect, column, &list.to_vec()).await,
        want,
        "{dialect:?} {column}, a Vec of {N}"
    );
}
pub async fn lists(ctx: &ExecutionContext, dialect: TxDialect) {
    ddl(ctx, &[
        "DROP TABLE IF EXISTS lists",
        "CREATE TABLE lists (id INT PRIMARY KEY, i BIGINT, f DOUBLE PRECISION, b BOOLEAN, t TEXT)",
        "INSERT INTO lists VALUES (1, 10, 0.5, TRUE, 'a'), (2, 20, 1.5, FALSE, 'b\", c'), (3, NULL, NULL, NULL, NULL)",
    ])
    .await;
    both(ctx, dialect, "i", [10_i64, 30], &[1]).await;
    both(ctx, dialect, "i", [Some(20_i64), None], &[2]).await;
    both(ctx, dialect, "i", [] as [i64; 0], &[]).await;
    both(ctx, dialect, "f", [0.5, 9.0], &[1]).await;
    both(ctx, dialect, "f", [Some(1.5), None], &[2]).await;
    both(ctx, dialect, "f", [] as [f64; 0], &[]).await;
    both(ctx, dialect, "b", [true], &[1]).await;
    both(ctx, dialect, "b", [Some(false), None], &[2]).await;
    both(ctx, dialect, "b", [] as [bool; 0], &[]).await;
    both(ctx, dialect, "t", ["a", "z"], &[1]).await;
    both(ctx, dialect, "t", [Some("b\", c"), None], &[2]).await;
    both(ctx, dialect, "t", [] as [&str; 0], &[]).await;
    ddl(ctx, &["DROP TABLE lists"]).await;
}
