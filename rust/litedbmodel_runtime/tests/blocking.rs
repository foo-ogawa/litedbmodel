//! Where the functions of `litedbmodel_runtime::blocking` can be called: from every thread that may wait, and nowhere
//! an async task would be held up — there they fail, and say what to do instead.
//!
//! Without a server; `blocking_livedb.rs` does the same on PostgreSQL and MySQL.

mod places;

use litedbmodel_runtime::{for_driver, SqliteDriver, TxDialect};
use std::sync::Arc;

// @verifies FR-504
#[test]
fn every_place_sqlite() {
    places::every_place(
        &for_driver(Arc::new(SqliteDriver::in_memory(&[]).unwrap())),
        TxDialect::Sqlite,
    );
}

/// Polled by something that is not tokio, a live driver says what it needs, before it looks for a server.
#[cfg(feature = "livedb")]
#[test]
fn a_live_database_needs_tokio() {
    use litedbmodel_runtime::{raw_query, PostgresDriver};
    use std::future::Future;

    let driver = PostgresDriver::connect("host=localhost user=nobody dbname=nothing").unwrap();
    let ctx = for_driver(Arc::new(driver));
    let mut read = Box::pin(raw_query(&ctx, "SELECT 1", &[]));
    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
    match read.as_mut().poll(&mut cx) {
        std::task::Poll::Ready(Err(e)) => {
            assert!(e.message.contains("need a tokio runtime"), "{}", e.message)
        }
        _ => panic!("the statement did not fail"),
    }
}
