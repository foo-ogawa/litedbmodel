//! Where the functions of `litedbmodel_runtime::blocking` can be called: from every thread that may wait, and nowhere
//! an async task would be held up — there they fail, and say what to do instead.
//!
//! SQLite runs in every build; PostgreSQL and MySQL behind the `livedb` feature and `LITEDBMODEL_TX_ISOLATION=1`.

use litedbmodel_runtime::{
    blocking, for_driver, raw_query, ExecutionContext, SqlFailure, SqliteDriver,
    TransactionOptions, TxDialect,
};
use std::sync::Arc;
use tokio::runtime::{Builder, Runtime};

/// A read and a transaction, and one inside the other.
fn use_it(ctx: &ExecutionContext, dialect: TxDialect) -> Result<(), String> {
    let read = |ctx: &ExecutionContext| {
        blocking::wait(raw_query(ctx, "SELECT 1 AS one", &[]))?.map(|rows| rows.len())
    };
    let run = || -> Result<(), SqlFailure> {
        assert_eq!(read(ctx)?, 1);
        let options = TransactionOptions::default();
        // The inner call has the outer context, and joins: on a connection of its own it would wait here for ever.
        assert_eq!(
            blocking::transaction(ctx, dialect, &options, |_| blocking::transaction(
                ctx, dialect, &options, read
            ))?,
            1
        );
        Ok(())
    };
    run().map_err(|e| e.message)
}
fn multi_thread() -> Runtime {
    Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap()
}
fn current_thread() -> Runtime {
    Builder::new_current_thread().enable_all().build().unwrap()
}

fn every_place(ctx: &ExecutionContext, dialect: TxDialect) {
    let call = || use_it(ctx, dialect);
    let owned = || {
        let ctx = ctx.clone();
        move || use_it(&ctx, dialect)
    };
    // Threads that may wait.
    call().expect("outside tokio");
    std::thread::spawn(owned())
        .join()
        .unwrap()
        .expect("a thread of its own");
    for rt in [multi_thread(), current_thread()] {
        let _inside = rt.enter();
        call().expect("Runtime::enter");
    }
    for rt in [multi_thread(), current_thread()] {
        rt.block_on(rt.spawn_blocking(owned()))
            .unwrap()
            .expect("spawn_blocking");
    }
    let rt = multi_thread();
    rt.block_on(rt.spawn({
        let call = owned();
        async move { tokio::task::block_in_place(call) }
    }))
    .unwrap()
    .expect("block_in_place");

    // Async tasks.
    let refused = |place: &str, result: Result<(), String>| {
        let message = result.expect_err(place);
        assert!(
            message.contains(".await") && message.contains("spawn_blocking"),
            "{place}: {message}"
        );
    };
    for rt in [multi_thread(), current_thread()] {
        refused("block_on", rt.block_on(async { call() }));
        let call = owned();
        refused(
            "a task",
            rt.block_on(rt.spawn(async move { call() })).unwrap(),
        );
    }
    let call = owned();
    let local = tokio::task::LocalSet::new();
    refused(
        "a LocalSet",
        local.block_on(&current_thread(), async {
            tokio::task::spawn_local(async move { call() })
                .await
                .unwrap()
        }),
    );
    // Being refused costs the task nothing of its budget: it still gets its turn.
    current_thread().block_on(async {
        for _ in 0..1000 {
            let _ = use_it(ctx, dialect);
        }
        tokio::task::yield_now().await;
    });
}

// @verifies FR-504
#[test]
fn every_place_sqlite() {
    every_place(
        &for_driver(Arc::new(SqliteDriver::in_memory(&[]).unwrap())),
        TxDialect::Sqlite,
    );
}

#[cfg(feature = "livedb")]
mod common;

#[cfg(feature = "livedb")]
mod live {
    use super::*;
    use std::future::Future;
    use std::time::{Duration, Instant};

    const GATE: &str = "LITEDBMODEL_TX_ISOLATION";

    #[test]
    fn every_place_postgres() {
        common::require_live_db(GATE);
        every_place(
            &for_driver(common::pg(&common::pg_conn_string())),
            TxDialect::Postgres,
        );
    }
    #[test]
    fn every_place_mysql() {
        common::require_live_db(GATE);
        every_place(
            &for_driver(common::mysql(&common::mysql_url())),
            TxDialect::Mysql,
        );
    }

    /// One driver, used from the blocking functions, from a tokio that keeps running and from one that stands still in
    /// between: each has connections of its own, for only its own tokio can receive on them.
    fn one_driver_in_every_runtime(ctx: &ExecutionContext, dialect: TxDialect) {
        let (busy, still) = (multi_thread(), current_thread());
        let read = || async {
            raw_query(ctx, "SELECT 1 AS one", &[])
                .await
                .map(|rows| rows.len())
                .unwrap()
        };
        let started = Instant::now();
        for _ in 0..3 {
            use_it(ctx, dialect).unwrap();
            assert_eq!(busy.block_on(read()), 1);
            assert_eq!(still.block_on(read()), 1);
        }
        drop(still); // its connections with it
        assert_eq!(current_thread().block_on(read()), 1);
        use_it(ctx, dialect).unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "nobody waited for a connection of another tokio"
        );
    }
    #[test]
    fn one_driver_in_every_runtime_postgres() {
        common::require_live_db(GATE);
        one_driver_in_every_runtime(
            &for_driver(common::pg(&common::pg_conn_string())),
            TxDialect::Postgres,
        );
    }
    #[test]
    fn one_driver_in_every_runtime_mysql() {
        common::require_live_db(GATE);
        one_driver_in_every_runtime(
            &for_driver(common::mysql(&common::mysql_url())),
            TxDialect::Mysql,
        );
    }

    /// Polled by something that is not tokio, a live driver says what it needs.
    #[test]
    fn a_live_database_needs_tokio() {
        common::require_live_db(GATE);
        let ctx = for_driver(common::pg(&common::pg_conn_string()));
        let mut read = Box::pin(raw_query(&ctx, "SELECT 1", &[]));
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        match read.as_mut().poll(&mut cx) {
            std::task::Poll::Ready(Err(e)) => {
                assert!(e.message.contains("need a tokio runtime"), "{}", e.message)
            }
            _ => panic!("the statement did not fail"),
        }
    }
}
