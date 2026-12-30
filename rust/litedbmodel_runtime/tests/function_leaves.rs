//! The leaves that take the body as a function (`run_in_transaction` / `run_with_writer`), called as a
//! generated module calls them: the body maps the failure of a leaf it calls with `BehaviorError::op_failed`,
//! so the leaf's failure is the cause. The PostgreSQL and MySQL legs run on the live PG (:5433) and MySQL
//! (:3307).
#![cfg(feature = "livedb")]

use std::cell::Cell;
use std::error::Error;
use std::sync::mpsc;
use std::time::Duration;

use litedbmodel_runtime::generated::{
    _TransactionOptions, run_in_transaction, run_sql, run_with_writer, BehaviorError,
};
use litedbmodel_runtime::internal::{
    seam_execute, seam_run, transaction, StatementIntent, TxDialect,
};
use litedbmodel_runtime::internal::{write_sql, WireValue};
use litedbmodel_runtime::{
    for_driver, with_ambient_context, Driver, ExecutionContext, MysqlDriver, PostgresDriver,
    SqlFailure, TransactionOptions,
};

mod common;

use common::{first_i64, mysql_url, no_retry, pg_conn_string};

/// The gate this suite runs behind (declared in `livedb-gates.env`).
// @implements GEN-3
const GATE: &str = "LITEDBMODEL_TX_BOUNDARY";
// @implements GEN-3
const TBL: &str = "fn_leaf_rust";

// @implements GEN-3
fn write(sql: &str, params: Vec<WireValue>) -> Result<i64, BehaviorError> {
    write_sql(sql, params, "", "", 0, 0, None).map_err(BehaviorError::op_failed)
}

// @implements GEN-3
fn admin_run(admin: &dyn Driver, sql: &str) {
    common::scoped(|| {
        seam_run(&for_driver(admin), sql, &[], &StatementIntent::write()).expect(sql);
    });
}

/// The tests share one table: they run one after another, each holding this while it uses the table.
// @implements GEN-3
static TABLE: std::sync::Mutex<()> = std::sync::Mutex::new(());

// @implements GEN-3
fn reset(admin: &dyn Driver) -> std::sync::MutexGuard<'static, ()> {
    let table = TABLE.lock().unwrap_or_else(|e| e.into_inner());
    admin_run(admin, &format!("DROP TABLE IF EXISTS {TBL}"));
    admin_run(
        admin,
        &format!("CREATE TABLE {TBL} (id INT PRIMARY KEY, v INT NOT NULL)"),
    );
    admin_run(
        admin,
        &format!("INSERT INTO {TBL} (id, v) VALUES (1, 0), (2, 0), (3, 0), (4, 0), (5, 0)"),
    );
    table
}

// @implements GEN-3
fn drop_table(admin: &dyn Driver) {
    admin_run(admin, &format!("DROP TABLE IF EXISTS {TBL}"));
}

// @implements GEN-3
fn value(admin: &dyn Driver, id: i64) -> i64 {
    common::scoped(|| {
        first_i64(
            &seam_execute(
                &for_driver(admin),
                &format!("SELECT v FROM {TBL} WHERE id = {id}"),
                &[],
                &StatementIntent::read(),
            )
            .expect("read"),
        )
    })
}

/// The SQL failure among the causes of `e`.
// @implements GEN-3, API-1
fn sql_failure(e: &BehaviorError) -> Option<&SqlFailure> {
    let mut cause: Option<&(dyn Error + 'static)> = Some(e);
    while let Some(c) = cause {
        if let Some(sql) = c.downcast_ref::<SqlFailure>() {
            return Some(sql);
        }
        cause = c.source();
    }
    None
}

/// A deadlock in the first attempt: the body runs again with its argument computed again, and commits. The
/// other transaction holds four rows, so the database undoes the body's transaction, the smaller one.
// @implements GEN-3, TX-10
fn deadlock_retried(dialect: TxDialect, connect: impl Fn() -> Box<dyn Driver + Send> + Sync) {
    let admin = connect();
    let _table = reset(admin.as_ref());
    let wait = Duration::from_secs(30);
    let (held, other_held) = mpsc::channel::<()>();
    let (go, other_go) = mpsc::channel::<()>();
    std::thread::scope(|s| {
        let connect = &connect;
        let other = s.spawn(move || {
            common::scoped(|| {
                let own = connect();
                let ctx = for_driver(own.as_ref());
                transaction(&ctx, dialect, &no_retry(), |tx| {
                    // PostgreSQL aborts the transaction whose check finds the cycle: only the body's checks in time.
                    if matches!(dialect, TxDialect::Postgres) {
                        seam_run(
                            tx,
                            "SET LOCAL deadlock_timeout = '10s'",
                            &[],
                            &StatementIntent::write(),
                        )?;
                    }
                    seam_run(
                        tx,
                        &format!("UPDATE {TBL} SET v = v + 10 WHERE id IN (2, 3, 4, 5)"),
                        &[],
                        &StatementIntent::write(),
                    )?;
                    held.send(()).expect("signal");
                    other_go.recv_timeout(wait).expect("the body wrote row 1");
                    seam_run(
                        tx,
                        &format!("UPDATE {TBL} SET v = v + 100 WHERE id = 1"),
                        &[],
                        &StatementIntent::write(),
                    )
                    .map(|_| ())
                })
            })
        });
        other_held
            .recv_timeout(wait)
            .expect("the other transaction holds its rows");
        let driver = connect();
        let ctx = for_driver(driver.as_ref());
        let attempts = Cell::new(0i64);
        let result = with_ambient_context(&ctx, || {
            run_in_transaction(
                || {
                    attempts.set(attempts.get() + 1);
                    let by = attempts.get();
                    write(
                        &format!("UPDATE {TBL} SET v = v + ? WHERE id = 1"),
                        vec![WireValue::Int(by)],
                    )?;
                    if by == 1 {
                        go.send(()).expect("signal");
                    }
                    write(&format!("UPDATE {TBL} SET v = v + 1 WHERE id = 2"), vec![])?;
                    Ok(by)
                },
                None,
                Some(_TransactionOptions {
                    retryDuration: Some(10),
                    ..Default::default()
                }),
            )
        });
        let other = other.join().expect("the other transaction");
        assert!(other.is_ok(), "the other transaction: {other:?}");
        assert_eq!(result.expect("the transaction").expect("the body"), 2);
        assert_eq!(attempts.get(), 2);
    });
    assert_eq!(value(admin.as_ref(), 1), 102);
    assert_eq!(value(admin.as_ref(), 2), 11);
    drop_table(admin.as_ref());
}

// @verifies GEN-3, TX-10, FR-032-02
#[test]
fn transaction_leaf_retries_a_deadlock_pg() {
    common::require_live_db(GATE);
    deadlock_retried(TxDialect::Postgres, || {
        Box::new(PostgresDriver::connect(&pg_conn_string()).expect("pg connect"))
    });
}

// @verifies GEN-3, TX-10, FR-032-02
#[test]
fn transaction_leaf_retries_a_deadlock_mysql() {
    common::require_live_db(GATE);
    deadlock_retried(TxDialect::Mysql, || {
        Box::new(MysqlDriver::connect(&mysql_url()).expect("mysql connect"))
    });
}

/// A test on PostgreSQL, with the table reset.
// @implements GEN-3
fn on_pg<R>(f: impl FnOnce(&PostgresDriver, &ExecutionContext) -> R) -> R {
    common::require_live_db(GATE);
    let admin = PostgresDriver::connect(&pg_conn_string()).expect("pg connect");
    let _table = reset(&admin);
    let driver = PostgresDriver::connect(&pg_conn_string()).expect("pg connect");
    let ctx = for_driver(&driver);
    let r = f(&admin, &ctx);
    drop_table(&admin);
    r
}

/// A failure of the body that is not the database's comes out of the leaf as it is (`Ok(Err)`), and nothing is
/// saved.
// @verifies GEN-3, FR-007-02
#[test]
fn transaction_leaf_keeps_the_body_failure_pg() {
    on_pg(|admin, ctx| {
        let result = with_ambient_context(ctx, || {
            run_in_transaction(
                || -> Result<i64, BehaviorError> {
                    write(&format!("UPDATE {TBL} SET v = 5 WHERE id = 1"), vec![])?;
                    Err(BehaviorError::new("INT_OVERFLOW", "integer overflow"))
                },
                None,
                None,
            )
        });
        let failure = result
            .expect("no failure of the transaction")
            .expect_err("the body's failure");
        assert_eq!(failure.code, "INT_OVERFLOW");
        assert_eq!(value(admin, 1), 0);
    });
}

/// The database's code of a failed statement is reached from the body's failure through `source()`.
// @verifies API-1
#[test]
fn sql_failure_code_is_reached_through_source_pg() {
    on_pg(|_, ctx| {
        let result = with_ambient_context(ctx, || {
            run_in_transaction(
                || write(&format!("INSERT INTO {TBL} (id, v) VALUES (1, 0)"), vec![]),
                None,
                None,
            )
        });
        let failure = result
            .expect("no failure of the transaction")
            .expect_err("the duplicate key");
        assert_eq!(failure.code, "OP_FAILED");
        let sql = sql_failure(&failure).expect("the SQL failure is a cause");
        assert_eq!(sql.db_code().as_deref(), Some("23505"));
        let driver = sql
            .source()
            .and_then(|e| e.downcast_ref::<tokio_postgres::Error>())
            .expect("the driver's error is the SQL failure's source");
        assert_eq!(driver.as_db_error().map(|d| d.code().code()), Some("23505"));
    });
}

/// The same on MySQL: the error number.
// @verifies API-1
#[test]
fn sql_failure_code_is_reached_through_source_mysql() {
    common::require_live_db(GATE);
    let admin = MysqlDriver::connect(&mysql_url()).expect("mysql connect");
    let _table = reset(&admin);
    let driver = MysqlDriver::connect(&mysql_url()).expect("mysql connect");
    let ctx = for_driver(&driver);
    let result = with_ambient_context(&ctx, || {
        run_in_transaction(
            || write(&format!("INSERT INTO {TBL} (id, v) VALUES (1, 0)"), vec![]),
            None,
            None,
        )
    });
    drop_table(&admin);
    let failure = result
        .expect("no failure of the transaction")
        .expect_err("the duplicate key");
    assert_eq!(
        sql_failure(&failure)
            .and_then(SqlFailure::db_code)
            .as_deref(),
        Some("1062")
    );
}

/// The failure returned is the one of the attempt that ran last: the first attempt fails (not a SQL failure)
/// and its ROLLBACK fails on the lost connection, so the transaction runs again; the second attempt fails with
/// a SQL failure (as `DBModel::transaction` sees one from a leaf called directly), which keeps its cause.
// @verifies GEN-3, TX-10
#[test]
fn the_failure_of_the_last_attempt_is_returned_pg() {
    on_pg(|admin, ctx| {
        let attempts = Cell::new(0);
        let result = with_ambient_context(ctx, || {
            run_in_transaction(
                || -> Result<i64, BehaviorError> {
                    attempts.set(attempts.get() + 1);
                    if attempts.get() == 1 {
                        // Another connection ends this one, which is in the transaction and between statements.
                        let ended = common::scoped(|| {
                            first_i64(
                                &seam_execute(
                                    &for_driver(admin),
                                    "SELECT count(pg_terminate_backend(pid)) AS n FROM pg_stat_activity \
                                     WHERE datname = current_database() AND pid <> pg_backend_pid() \
                                     AND state = 'idle in transaction'",
                                    &[],
                                    &StatementIntent::read(),
                                )
                                .expect("terminate"),
                            )
                        });
                        assert_eq!(ended, 1);
                        std::thread::sleep(Duration::from_millis(100));
                        return Err(BehaviorError::new("FIRST", "the first attempt"));
                    }
                    run_sql("SELECT 1 / 0", vec![], None)
                },
                None,
                Some(_TransactionOptions {
                    retryDuration: Some(10),
                    ..Default::default()
                }),
            )
        });
        assert_eq!(attempts.get(), 2, "{result:?}");
        let failure = result
            .expect("no failure of the transaction")
            .expect_err("the second attempt's failure");
        assert_eq!(failure.code, "SQL_FAILURE", "{failure}");
        assert_eq!(
            sql_failure(&failure)
                .and_then(SqlFailure::db_code)
                .as_deref(),
            Some("22012")
        );
    });
}

/// A record field left `Null` (or no record) keeps the default the TypeScript transaction has; `rollbackOnly`
/// set saves nothing and yields the body's result.
// @verifies GEN-3, TX-10, TX-10-01, FR-007-03
#[test]
fn transaction_leaf_options_keep_the_defaults_pg() {
    let d = litedbmodel_runtime::TransactionOptions::default();
    assert_eq!(
        (
            d.retry_on_error,
            d.retry_limit,
            d.retry_duration_ms,
            d.rollback_only
        ),
        (true, 3, 200, false)
    );
    on_pg(|admin, ctx| {
        let set = || write(&format!("UPDATE {TBL} SET v = 7 WHERE id = 1"), vec![]);
        let preview = with_ambient_context(ctx, || {
            run_in_transaction(
                set,
                None,
                Some(_TransactionOptions {
                    rollbackOnly: Some(true),
                    ..Default::default()
                }),
            )
        });
        assert_eq!(preview.expect("transaction").expect("body"), 1);
        assert_eq!(value(admin, 1), 0);
        let saved = with_ambient_context(ctx, || run_in_transaction(set, None, None));
        assert_eq!(saved.expect("transaction").expect("body"), 1);
        assert_eq!(value(admin, 1), 7);
        let read = with_ambient_context(ctx, || run_with_writer(|| Ok("read"), None));
        assert_eq!(read.expect("with writer").expect("body"), "read");
    });
}

/// A duplicate key is a constraint violation, and its number decides that it is not retried: its message (which
/// carries the statement) reads like a lost connection.
// @verifies TX-14, FR-032-05
#[test]
fn a_duplicate_key_is_a_constraint_violation_and_not_retried_pg() {
    on_pg(|_, ctx| {
        let attempts = Cell::new(0);
        let options = TransactionOptions {
            retry_duration_ms: 1,
            ..TransactionOptions::default()
        };
        let result = transaction(ctx, TxDialect::Postgres, &options, |tx| {
            attempts.set(attempts.get() + 1);
            seam_run(
                tx,
                &format!("UPDATE {TBL} SET id = 2 WHERE id = 1 /* connection closed */"),
                &[],
                &StatementIntent::write(),
            )
        });
        let failure = result.expect_err("the duplicate key");
        assert_eq!(
            (failure.kind.as_str(), failure.policy.as_str()),
            ("constraint_violation", "fail"),
            "{failure}"
        );
        assert_eq!(attempts.get(), 1, "{failure}");
    });
}

/// The same on MySQL: a duplicate key whose value reads like a deadlock.
// @verifies TX-14, FR-032-05
#[test]
fn a_duplicate_key_is_a_constraint_violation_and_not_retried_mysql() {
    common::require_live_db(GATE);
    let admin = MysqlDriver::connect(&mysql_url()).expect("mysql connect");
    let _table = reset(&admin);
    admin_run(
        &admin,
        &format!("ALTER TABLE {TBL} ADD COLUMN t VARCHAR(32) NULL UNIQUE"),
    );
    admin_run(
        &admin,
        &format!("UPDATE {TBL} SET t = 'Deadlock found 1213' WHERE id = 1"),
    );
    let driver = MysqlDriver::connect(&mysql_url()).expect("mysql connect");
    let ctx = for_driver(&driver);
    let attempts = Cell::new(0);
    let options = TransactionOptions {
        retry_duration_ms: 1,
        ..TransactionOptions::default()
    };
    let result = transaction(&ctx, TxDialect::Mysql, &options, |tx| {
        attempts.set(attempts.get() + 1);
        seam_run(
            tx,
            &format!("UPDATE {TBL} SET t = 'Deadlock found 1213' WHERE id = 2"),
            &[],
            &StatementIntent::write(),
        )
    });
    drop_table(&admin);
    let failure = result.expect_err("the duplicate key");
    assert_eq!(
        (failure.kind.as_str(), failure.policy.as_str()),
        ("constraint_violation", "fail"),
        "{failure}"
    );
    assert_eq!(attempts.get(), 1, "{failure}");
}
