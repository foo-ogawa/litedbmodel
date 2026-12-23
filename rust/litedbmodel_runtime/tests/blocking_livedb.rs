//! The functions of `litedbmodel_runtime::blocking` on PostgreSQL and MySQL: from every place, and with one driver in
//! several tokio runtimes. `blocking.rs` has what needs no server.
//!
//! Gated behind the `livedb` feature and `LITEDBMODEL_TX_ISOLATION=1`, like the other live rust suites.
#![cfg(feature = "livedb")]

mod common;
mod places;

use litedbmodel_runtime::{for_driver, raw_query, ExecutionContext, TxDialect};
use places::{current_thread, every_place, multi_thread, use_it};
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
