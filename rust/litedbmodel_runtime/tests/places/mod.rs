//! Every place a function of `litedbmodel_runtime::blocking` can be called from.

use litedbmodel_runtime::{
    blocking, raw_query, ExecutionContext, SqlFailure, TransactionOptions, TxDialect,
};
use tokio::runtime::{Builder, Runtime};

/// A read and a transaction, and one inside the other.
pub fn use_it(ctx: &ExecutionContext, dialect: TxDialect) -> Result<(), String> {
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
pub fn multi_thread() -> Runtime {
    Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap()
}
pub fn current_thread() -> Runtime {
    Builder::new_current_thread().enable_all().build().unwrap()
}

pub fn every_place(ctx: &ExecutionContext, dialect: TxDialect) {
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
