//! A transaction on a connection the application took ([`DBModel::acquire_connection`]) and
//! the counts of a pool. PostgreSQL and MySQL are gated like the other live suites:
//!   LITEDBMODEL_LIVEDB=1 cargo test -p litedbmodel_runtime --features livedb --test given_connection

#![cfg(feature = "livedb")]

use litedbmodel_runtime::internal::{execute_sql, write_sql, WireValue};
use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{
    AcquiredConnection, BehaviorError, ConfigDialect, DBConfig, DBConfigOptions, DBModel,
    TransactionOptions,
};

mod common;

use common::env;

const TBL: &str = "scp_given_rust";

/// The configuration of the process is one: the tests take turns.
static TURN: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn sqlite(name: &str) -> DBConfig {
    let path = std::env::temp_dir().join(format!("scp-given-{}-{name}.db", std::process::id()));
    let _ = std::fs::remove_file(&path);
    DBConfig {
        driver: Some(ConfigDialect::Sqlite),
        database: path.to_str().unwrap().into(),
        ..DBConfig::default()
    }
}

fn config(kind: ConfigDialect) -> DBConfig {
    let live = |prefix: &str, port: &str, database: String| DBConfig {
        driver: Some(kind),
        host: Some(env(&format!("{prefix}_HOST"), "127.0.0.1")),
        port: Some(env(&format!("{prefix}_PORT"), port).parse().unwrap()),
        database,
        user: Some(env(&format!("{prefix}_USER"), "testuser")),
        password: Some(env(&format!("{prefix}_PASSWORD"), "testpass")),
        // Where nothing listens, MySQL is tried until the wait ends: the run gate shortens it.
        timeout: env("LITEDBMODEL_ACQUIRE_TIMEOUT_SECS", "").parse().ok(),
        ..DBConfig::default()
    };
    match kind {
        ConfigDialect::Sqlite => sqlite("default"),
        ConfigDialect::Postgres => live("TEST_DB", "5433", env("TEST_DB_NAME", "testdb")),
        ConfigDialect::Mysql => live("TEST_MYSQL", "3307", env("TEST_MYSQL_DB", "testdb")),
    }
}

fn write(sql: &str) -> Result<i64, BehaviorError> {
    write_sql(sql, vec![], "", "", 0, 0, None)
}

fn insert(id: i64) -> Result<i64, BehaviorError> {
    write(&format!("INSERT INTO {TBL} (id) VALUES ({id})"))
}

/// The one integer column of the rows of `sql`.
fn ints(sql: &str) -> Vec<i64> {
    let rows = execute_sql(sql, vec![], "", "", 0, 0, None).expect("read");
    rows.iter()
        .map(|row| match row {
            WireValue::Row(r) => match r.entries[0].1 {
                WireValue::Int(n) => n,
                _ => panic!("an integer"),
            },
            _ => panic!("a row"),
        })
        .collect()
}

fn ids() -> Vec<i64> {
    ints(&format!("SELECT id FROM {TBL} ORDER BY id"))
}

/// The session a statement runs on.
fn session(kind: ConfigDialect) -> Vec<i64> {
    ints(match kind {
        ConfigDialect::Sqlite => "SELECT 1 AS s",
        ConfigDialect::Postgres => "SELECT pg_backend_pid() AS s",
        ConfigDialect::Mysql => "SELECT CONNECTION_ID() AS s",
    })
}

/// Run `test` in a request, with an empty table in the configured database.
fn on_a_database(kind: ConfigDialect, test: impl Fn(ConfigDialect)) {
    if kind != ConfigDialect::Sqlite {
        common::require_live_db("LITEDBMODEL_LIVEDB");
    }
    let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    DBModel::set_config(config(kind), DBConfigOptions::default()).unwrap();
    let table = || {
        write(&format!("DROP TABLE IF EXISTS {TBL}"))?;
        write(&format!("CREATE TABLE {TBL} (id INTEGER PRIMARY KEY)"))
    };
    DBModel::transaction(table, TransactionOptions::default()).unwrap();
    Middleware::run(|| test(kind));
}

fn on(connection: &AcquiredConnection) -> TransactionOptions {
    TransactionOptions {
        connection: Some(connection.clone()),
        retry_duration_ms: 0,
        ..TransactionOptions::default()
    }
}

fn failure(message: &str) -> BehaviorError {
    BehaviorError::new("TEST", message)
}

fn refused<R>(result: Result<R, BehaviorError>, why: &str) {
    let failure = result.err().expect("a refusal").message;
    assert!(failure.contains(why), "{failure}");
}

fn a_transaction_runs_on_the_connection_acquired(kind: ConfigDialect) {
    let connection = DBModel::acquire_connection().unwrap();
    let before = session(kind);
    let work = || {
        insert(1)?;
        Ok(session(kind))
    };
    let inside = DBModel::transaction(work, on(&connection)).unwrap();
    assert_eq!(inside, before, "the session of the transaction");
    let undone = || {
        insert(2)?;
        Err::<(), _>(failure("undo"))
    };
    let undone = DBModel::transaction(undone, on(&connection));
    assert_eq!(undone.unwrap_err().message, "undo");
    assert_eq!(ids(), [1]);
    connection.release();
    connection.release();
    assert_eq!(session(kind), before, "the request keeps it");
    refused(
        DBModel::transaction(|| insert(3), on(&connection)),
        "was released",
    );

    DBModel::acquire_connection().unwrap().discard();
    if kind != ConfigDialect::Sqlite {
        assert_ne!(session(kind), before, "it is dropped");
    }
}

// @verifies TX-7, TX-7-2, FR-033-01, FR-033-02
#[test]
fn a_transaction_runs_on_the_connection_acquired_sqlite() {
    on_a_database(
        ConfigDialect::Sqlite,
        a_transaction_runs_on_the_connection_acquired,
    );
}

// @verifies TX-7, TX-7-2, FR-033-01, FR-033-02
#[test]
fn a_transaction_runs_on_the_connection_acquired_postgres() {
    on_a_database(
        ConfigDialect::Postgres,
        a_transaction_runs_on_the_connection_acquired,
    );
}

// @verifies TX-7, TX-7-2, FR-033-01, FR-033-02
#[test]
fn a_transaction_runs_on_the_connection_acquired_mysql() {
    on_a_database(
        ConfigDialect::Mysql,
        a_transaction_runs_on_the_connection_acquired,
    );
}

fn inside_a_transaction_the_connection_is_that_of_the_transaction(_: ConfigDialect) {
    let connection = DBModel::acquire_connection().unwrap();
    let inner = || DBModel::transaction(|| insert(1), on(&connection));
    DBModel::transaction(inner, on(&connection)).unwrap();
    assert_eq!(ids(), [1]);
    refused(
        DBModel::transaction(inner, TransactionOptions::default()),
        "different connection",
    );
}

// @verifies TX-7-1
#[test]
fn inside_a_transaction_the_connection_is_that_of_the_transaction_sqlite() {
    on_a_database(
        ConfigDialect::Sqlite,
        inside_a_transaction_the_connection_is_that_of_the_transaction,
    );
}

// @verifies TX-7-1
#[test]
fn inside_a_transaction_the_connection_is_that_of_the_transaction_postgres() {
    on_a_database(
        ConfigDialect::Postgres,
        inside_a_transaction_the_connection_is_that_of_the_transaction,
    );
}

// @verifies TX-7-1
#[test]
fn inside_a_transaction_the_connection_is_that_of_the_transaction_mysql() {
    on_a_database(
        ConfigDialect::Mysql,
        inside_a_transaction_the_connection_is_that_of_the_transaction,
    );
}

fn a_connection_error_on_a_connection_given_is_not_retried(_: ConfigDialect) {
    let connection = DBModel::acquire_connection().unwrap();
    let runs = std::cell::Cell::new(0);
    let work = || {
        runs.set(runs.get() + 1);
        Err::<(), _>(failure("connection reset by peer"))
    };
    assert!(DBModel::transaction(work, on(&connection)).is_err());
    assert_eq!(runs.get(), 1);
}

// @verifies TX-7, TX-11, FR-033-03
#[test]
fn a_connection_error_on_a_connection_given_is_not_retried_sqlite() {
    on_a_database(
        ConfigDialect::Sqlite,
        a_connection_error_on_a_connection_given_is_not_retried,
    );
}

// @verifies TX-7, TX-11, FR-033-03
#[test]
fn a_connection_error_on_a_connection_given_is_not_retried_postgres() {
    on_a_database(
        ConfigDialect::Postgres,
        a_connection_error_on_a_connection_given_is_not_retried,
    );
}

// @verifies TX-7, TX-11, FR-033-03
#[test]
fn a_connection_error_on_a_connection_given_is_not_retried_mysql() {
    on_a_database(
        ConfigDialect::Mysql,
        a_connection_error_on_a_connection_given_is_not_retried,
    );
}

fn a_connection_of_another_database_is_refused(_: ConfigDialect) {
    let options = DBConfigOptions {
        connection: Some("other".into()),
        ..DBConfigOptions::default()
    };
    let other = DBModel::create_db_base(sqlite("other"), options).unwrap();
    let connection = other.acquire_connection().unwrap();
    refused(
        DBModel::transaction(|| insert(1), on(&connection)),
        "another database",
    );
    assert_eq!(ids(), [0; 0]);
}

// @verifies TX-7, TX-7-3, FR-033-04
#[test]
fn a_connection_of_another_database_is_refused_sqlite() {
    on_a_database(
        ConfigDialect::Sqlite,
        a_connection_of_another_database_is_refused,
    );
}

// @verifies TX-7, TX-7-3, FR-033-04
#[test]
fn a_connection_of_another_database_is_refused_postgres() {
    on_a_database(
        ConfigDialect::Postgres,
        a_connection_of_another_database_is_refused,
    );
}

// @verifies TX-7, TX-7-3, FR-033-04
#[test]
fn a_connection_of_another_database_is_refused_mysql() {
    on_a_database(
        ConfigDialect::Mysql,
        a_connection_of_another_database_is_refused,
    );
}

fn the_counts_of_the_pool_of_a_database(_: ConfigDialect) {
    ids();
    let status = DBModel::pool_status().unwrap().expect("a pool");
    assert!(status.open >= 1 && status.idle < status.open, "{status:?}");
}

// @verifies CONF-14
#[test]
fn the_counts_of_the_pool_of_a_database_sqlite() {
    on_a_database(ConfigDialect::Sqlite, the_counts_of_the_pool_of_a_database);
}

// @verifies CONF-14
#[test]
fn the_counts_of_the_pool_of_a_database_postgres() {
    on_a_database(
        ConfigDialect::Postgres,
        the_counts_of_the_pool_of_a_database,
    );
}

// @verifies CONF-14
#[test]
fn the_counts_of_the_pool_of_a_database_mysql() {
    on_a_database(ConfigDialect::Mysql, the_counts_of_the_pool_of_a_database);
}
