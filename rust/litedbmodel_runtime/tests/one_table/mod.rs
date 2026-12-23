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
