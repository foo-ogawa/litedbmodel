//! The `query_timeout` of SQLite: a statement over it fails, and the connection is used again.
#![cfg(feature = "livedb")]

use std::time::{Duration, Instant};

use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{
    close_all_pools, BehaviorError, ConfigDialect, DBConfig, DBConfigOptions, DBModel,
    TransactionOptions,
};

/// A read whose rows go on for long, and one that gives its row only at the end.
const MANY: &str =
    "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 1000000000) SELECT x FROM c";
const LONG: &str =
    "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 1000000000) SELECT count(*) AS n FROM c";

/// The configuration is of the process: one test at a time.
static TURN: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn configure(database: &str) {
    let config = DBConfig {
        driver: Some(ConfigDialect::Sqlite),
        database: database.to_string(),
        query_timeout: Some(1),
        ..DBConfig::default()
    };
    DBModel::set_config(config, DBConfigOptions::default()).unwrap();
}

fn write(statements: &[&str]) -> Result<(), BehaviorError> {
    Middleware::run(|| {
        DBModel::transaction(
            || {
                for statement in statements {
                    DBModel::execute(statement, &[])?;
                }
                Ok(())
            },
            TransactionOptions::default(),
        )
    })
}

fn rows() -> usize {
    Middleware::run(|| DBModel::query("SELECT id FROM t", &[]))
        .unwrap()
        .len()
}

fn over_limit(start: Instant, failed: bool) {
    let took = start.elapsed();
    assert!(
        failed && took >= Duration::from_millis(900) && took < Duration::from_secs(30),
        "failed={failed} after {took:?}"
    );
}

fn databases() -> [String; 2] {
    let file = std::env::temp_dir().join(format!("sqlite_limit_{}", std::process::id()));
    let _ = std::fs::remove_file(&file);
    [":memory:".to_string(), file.to_string_lossy().into_owned()]
}

fn opened(database: &str) {
    configure(database);
    write(&["CREATE TABLE t (id INTEGER)", "INSERT INTO t VALUES (1)"]).unwrap();
}

// @verifies FR-040-05
#[test]
fn a_statement_over_the_query_timeout_of_sqlite_fails_and_the_connection_is_used_again() {
    let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    for database in databases() {
        opened(&database);
        for read in [LONG, MANY] {
            let start = Instant::now();
            let failed = Middleware::run(|| DBModel::query(read, &[])).is_err();
            over_limit(start, failed);
            assert_eq!(rows(), 1, "{database}");
        }
        let start = Instant::now();
        let insert = format!("INSERT INTO t {LONG}");
        let failed = write(&["INSERT INTO t VALUES (2)", &insert]).is_err();
        over_limit(start, failed);
        assert_eq!(rows(), 1, "{database}");
        close_all_pools();
    }
}

// SQLite ends the transaction by itself: the connection is kept, and an in-memory database with it.
// @verifies TX-13
#[test]
fn a_transaction_sqlite_rolled_back_keeps_the_connection_of_sqlite() {
    let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    for database in databases() {
        opened(&database);
        write(&["CREATE TABLE u (id INTEGER PRIMARY KEY)"]).unwrap();
        let twice = write(&[
            "INSERT INTO u VALUES (1)",
            "INSERT OR ROLLBACK INTO u VALUES (1)",
        ]);
        assert!(twice.is_err());
        assert_eq!(rows(), 1, "{database}");
        close_all_pools();
    }
}
