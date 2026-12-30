//! How often a transaction runs again, on a file of SQLite. It has no connection to lose and no deadlock: the function of
//! the transaction, or a middleware at the COMMIT, fails as with one, and what runs again is the same on every database.
#![cfg(feature = "livedb")]

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use litedbmodel_runtime::middleware::{
    create_middleware, use_middleware, Middleware, SqlHookFn, SqlNext,
};
use litedbmodel_runtime::{
    BehaviorError, ConfigDialect, DBConfig, DBConfigOptions, DBModel, SqlFailure,
    TransactionOptions, Value,
};

/// The configuration of the process is one: the tests take turns.
static TURN: Mutex<()> = Mutex::new(());

const LOST: &str = "error communicating with database: connection reset by peer";
const DEADLOCK: &str = "deadlock detected";

fn failure(message: &str) -> SqlFailure {
    SqlFailure {
        wrapped: None,
        kind: "driver_error".into(),
        policy: "fail".into(),
        sqlite_code: None,
        message: message.into(),
    }
}

/// Runs `body` in a request on a new file with the table `retry`.
fn on_a_file(body: impl Fn()) {
    let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    let path = std::env::temp_dir().join(format!("lm-retry-{}.db", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let config = DBConfig {
        driver: Some(ConfigDialect::Sqlite),
        database: path.to_str().unwrap().into(),
        ..DBConfig::default()
    };
    DBModel::set_config(config, DBConfigOptions::default()).expect("set_config");
    Middleware::run(|| {
        DBModel::execute("CREATE TABLE retry (run INT)", &[]).expect("the table");
        body();
    });
    let _ = std::fs::remove_file(&path);
}

/// Writes a row in each run, which then fails with the next of `failures`: when each run began, and how it ended.
fn tried(failures: &[&str]) -> (Vec<Instant>, Result<(), BehaviorError>) {
    let at = Mutex::new(Vec::new());
    let work = || {
        let mut at = at.lock().unwrap();
        at.push(Instant::now());
        let insert = format!("INSERT INTO retry (run) VALUES ({})", at.len());
        DBModel::execute(&insert, &[])?;
        match failures.get(at.len() - 1) {
            Some(message) => {
                let mut failed = BehaviorError::new("TEST", *message);
                failed.cause = Some(Arc::new(failure(message)));
                Err(failed)
            }
            None => Ok(()),
        }
    };
    let options = TransactionOptions {
        retry_limit: 3,
        retry_duration_ms: 40,
        ..TransactionOptions::default()
    };
    let ended = DBModel::transaction(work, options);
    (at.into_inner().unwrap(), ended)
}

fn saved() -> Vec<i64> {
    let rows = DBModel::query("SELECT run FROM retry", &[]).expect("the rows");
    rows.iter().map(|r| r.get::<i64>("run").unwrap()).collect()
}

// @verifies FR-032-02, FR-032-04
#[test]
fn a_transaction_runs_again_the_times_that_are_set_sqlite() {
    on_a_file(|| {
        let (at, ended) = tried(&[LOST, DEADLOCK]);
        ended.expect("the third run");
        assert_eq!(at.len(), 3);
        assert!(at[1] - at[0] >= Duration::from_millis(40));
        assert!(at[2] - at[1] >= Duration::from_millis(80));
        let (at, ended) = tried(&[DEADLOCK; 3]);
        assert!(ended.unwrap_err().message.contains(DEADLOCK));
        assert_eq!(at.len(), 3);
        assert_eq!(saved(), [3]);
    });
}

// @verifies FR-032-01, FR-032-03
#[test]
fn a_connection_failure_at_the_commit_is_not_tried_again_sqlite() {
    on_a_file(|| {
        let hook = SqlHookFn(|sql: &str, params: &[Value], next: &SqlNext| {
            let done = next(sql, params);
            if sql == "COMMIT" {
                return Err(failure(LOST));
            }
            done
        });
        use_middleware(&create_middleware(Some(hook), None::<fn()>));
        let (at, ended) = tried(&[]);
        assert!(ended.unwrap_err().message.contains(LOST));
        assert_eq!(at.len(), 1);
        assert_eq!(saved(), [1]); // the database had it: a second run would write twice
    });
}
