//! Statements that one request runs at the same time, as generated code does for relations that do not depend on each
//! other: each on a connection of its own, or one after the other inside a transaction.
//!
//! PostgreSQL and MySQL, behind the `livedb` feature and `LITEDBMODEL_TX_ISOLATION=1`.
#![cfg(feature = "livedb")]

mod common;

use litedbmodel_runtime::{
    blocking, for_driver, rt, transaction, with_ambient_context, Driver, ExecutionContext,
    SqlFailure, TransactionOptions, TxDialect,
};
use std::sync::Arc;
use std::time::{Duration, Instant};

const GATE: &str = "LITEDBMODEL_TX_ISOLATION";
const EACH: Duration = Duration::from_millis(100);

/// The statement of one step: 100 ms, then the number of its connection.
fn slow(dialect: TxDialect) -> &'static str {
    match dialect {
        TxDialect::Mysql => "SELECT CONNECTION_ID() + SLEEP(0.1) AS id",
        _ => "SELECT pg_backend_pid() AS id FROM pg_sleep(0.1)",
    }
}
async fn step(sql: &str) -> Result<i64, SqlFailure> {
    let mut id = 0;
    let read = rt::query(sql, rt::READ, &["id"], &[], |row| {
        id = rt::int(row, 0, "step", "id")?;
        Ok(())
    });
    read.await
        .map_err(|e| SqlFailure::new(e.to_string()))?
        .map_err(|e| SqlFailure::new(e.message))?;
    Ok(id)
}
async fn four(sql: &str) -> Result<Vec<i64>, SqlFailure> {
    let (a, b, c, d) = tokio::join!(step(sql), step(sql), step(sql), step(sql));
    let mut ids = vec![a?, b?, c?, d?];
    ids.sort_unstable();
    ids.dedup();
    Ok(ids)
}

fn at_the_same_time(
    driver: Arc<dyn Driver>,
    idle: impl Fn() -> (usize, usize),
    dialect: TxDialect,
) {
    let ctx: &ExecutionContext = &for_driver(driver);
    let sql = slow(dialect);
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        with_ambient_context(ctx, four(sql)).await.unwrap(); // the connections are open now
        let started = Instant::now();
        assert_eq!(
            with_ambient_context(ctx, four(sql)).await.unwrap().len(),
            4,
            "a connection each"
        );
        assert!(started.elapsed() < 3 * EACH, "{:?}", started.elapsed());

        let started = Instant::now();
        let ids = transaction(ctx, dialect, &TransactionOptions::default(), |_| four(sql))
            .await
            .unwrap();
        assert_eq!(ids.len(), 1, "the connection of the transaction");
        assert!(started.elapsed() >= 4 * EACH, "{:?}", started.elapsed());

        // One of them fails: the others are over before the failure is reported, and every connection is back.
        let failed = with_ambient_context(ctx, async {
            tokio::join!(step("SELECT id FROM no_such_table"), step(sql), step(sql))
        })
        .await;
        assert!(failed.0.is_err() && failed.1.is_ok() && failed.2.is_ok());
        let (all, free) = idle();
        assert_eq!(all, free);

        // All of them are dropped: their connections are closed, and the next request is served.
        assert!(
            tokio::time::timeout(EACH / 2, with_ambient_context(ctx, four(sql)))
                .await
                .is_err()
        );
        assert_eq!(with_ambient_context(ctx, four(sql)).await.unwrap().len(), 4);
        assert!(tokio::time::timeout(
            EACH / 2,
            transaction(ctx, dialect, &TransactionOptions::default(), |_| four(sql))
        )
        .await
        .is_err());
        assert_eq!(
            transaction(ctx, dialect, &TransactionOptions::default(), |_| four(sql))
                .await
                .unwrap()
                .len(),
            1
        );
    });
    // And from a thread without tokio.
    assert_eq!(blocking::run(ctx, four(sql)).unwrap().len(), 4);
}

#[test]
fn at_the_same_time_postgres() {
    common::require_live_db(GATE);
    let driver = common::pg(&common::pg_conn_string());
    let counted = driver.clone();
    at_the_same_time(
        driver,
        move || (counted.total_connections(), counted.idle_connections()),
        TxDialect::Postgres,
    );
}
#[test]
fn at_the_same_time_mysql() {
    common::require_live_db(GATE);
    let driver = common::mysql(&common::mysql_url());
    let counted = driver.clone();
    at_the_same_time(
        driver,
        move || (counted.total_connections(), counted.idle_connections()),
        TxDialect::Mysql,
    );
}
