//! A transaction whose body catches the failure of a statement and goes on, after the database undid the
//! transaction: `transaction` fails with `transaction_rolled_back`, and nothing of it is saved. The PostgreSQL and MySQL
//! legs run on the live PG (:5433) and MySQL (:3307).
#![cfg(feature = "livedb")]

use std::cell::Cell;
use std::sync::mpsc;
use std::time::Duration;

use litedbmodel_runtime::internal::ExecDdl;
use litedbmodel_runtime::internal::{
    seam_execute, seam_run, transaction, StatementIntent, TxDialect,
};
use litedbmodel_runtime::{for_driver, Driver, MysqlDriver, PostgresDriver};

mod common;

use common::{first_i64, mysql_url, no_retry, pg_conn_string};

/// The gate this suite runs behind (declared in `livedb-gates.env`).
// @implements TX-13
const GATE: &str = "LITEDBMODEL_TX_BOUNDARY";
// @implements TX-13
const TBL: &str = "tx_rolled_back_rust";

// @verifies TX-13, TX-13-01
#[test]
fn postgres_commit_answered_rollback_fails_and_saves_nothing() {
    common::scoped(|| {
        common::require_live_db(GATE);
        let driver = PostgresDriver::connect(&pg_conn_string()).expect("pg connect");
        driver
            .exec_ddl(&[
                format!("DROP TABLE IF EXISTS {TBL}"),
                format!("CREATE TABLE {TBL} (id INTEGER PRIMARY KEY)"),
                format!("INSERT INTO {TBL} (id) VALUES (1)"),
            ])
            .expect("pg reset");
        let ctx = for_driver(&driver);
        let result = transaction(&ctx, TxDialect::Postgres, &no_retry(), |tx| {
            seam_run(
                tx,
                &format!("INSERT INTO {TBL} (id) VALUES (2)"),
                &[],
                &StatementIntent::write(),
            )?;
            let _ = seam_run(
                tx,
                &format!("INSERT INTO {TBL} (id) VALUES (1)"),
                &[],
                &StatementIntent::write(),
            );
            Ok("saved")
        });
        let failure = result.expect_err("the transaction saved nothing");
        assert_eq!(failure.kind, "transaction_rolled_back", "{failure}");
        assert!(failure.message.contains("23505"), "{failure}");
        let rows = driver
            .prepare(&format!("SELECT count(*) AS n FROM {TBL} WHERE id > 1"))
            .all(&[])
            .expect("count");
        assert_eq!(first_i64(&rows), 0);
        driver
            .exec_ddl(&[format!("DROP TABLE IF EXISTS {TBL}")])
            .expect("pg drop");
    });
}

// @verifies TX-13, TX-13-01
#[test]
fn mysql_deadlock_fails_saves_nothing_and_the_connection_goes_on() {
    common::require_live_db(GATE);
    let admin = MysqlDriver::connect(&mysql_url()).expect("mysql connect");
    admin
        .exec_ddl(&[
            format!("DROP TABLE IF EXISTS {TBL}"),
            format!("CREATE TABLE {TBL} (id INT PRIMARY KEY, v INT NOT NULL)"),
            format!("INSERT INTO {TBL} (id, v) VALUES (1, 0), (2, 0)"),
        ])
        .expect("mysql reset");
    let heavy: Vec<String> = (0..50).map(|i| format!("({}, 2)", -1 - i)).collect();
    let wait = Duration::from_secs(30);
    let (other_wrote, other_first) = mpsc::channel::<()>();
    let (this_wrote, this_first) = mpsc::channel::<()>();
    std::thread::scope(|s| {
        // The other transaction has written more rows: the database undoes this one, the smaller
        let other = s.spawn(move || {
            let own = MysqlDriver::connect(&mysql_url()).expect("mysql connect");
            let ctx = for_driver(&own);
            transaction(&ctx, TxDialect::Mysql, &no_retry(), |tx| {
                for sql in [
                    format!("INSERT INTO {TBL} (id, v) VALUES {}", heavy.join(", ")),
                    format!("UPDATE {TBL} SET v = 2 WHERE id = 2"),
                ] {
                    seam_run(tx, &sql, &[], &StatementIntent::write())?;
                }
                other_wrote.send(()).expect("signal");
                this_first
                    .recv_timeout(wait)
                    .expect("this transaction wrote its first row");
                seam_run(
                    tx,
                    &format!("UPDATE {TBL} SET v = 2 WHERE id = 1"),
                    &[],
                    &StatementIntent::write(),
                )
                .map(|_| ())
            })
        });
        common::scoped(|| {
            let driver = MysqlDriver::connect(&mysql_url()).expect("mysql connect");
            let ctx = for_driver(&driver);
            let connection_id = "SELECT CONNECTION_ID() AS id";
            let inside = Cell::new(-1);
            other_first
                .recv_timeout(wait)
                .expect("the other transaction wrote its first row");
            let result = transaction(&ctx, TxDialect::Mysql, &no_retry(), |tx| {
                inside.set(first_i64(&seam_execute(
                    tx,
                    connection_id,
                    &[],
                    &StatementIntent::read(),
                )?));
                seam_run(
                    tx,
                    &format!("UPDATE {TBL} SET v = 1 WHERE id = 1"),
                    &[],
                    &StatementIntent::write(),
                )?;
                // Both have written their first row: each now writes the row the other holds
                this_wrote.send(()).expect("signal");
                for sql in [
                    format!("UPDATE {TBL} SET v = 1 WHERE id = 2"),
                    format!("INSERT INTO {TBL} (id, v) VALUES (3, 1)"),
                ] {
                    let _ = seam_run(tx, &sql, &[], &StatementIntent::write());
                }
                Ok("saved")
            });
            let failure = result.expect_err("the transaction saved nothing");
            assert_eq!(failure.kind, "transaction_rolled_back", "{failure}");
            assert!(failure.message.contains("1213"), "{failure}");
            let next = seam_execute(&ctx, connection_id, &[], &StatementIntent::read())
                .expect("the next statement");
            assert_eq!(first_i64(&next), inside.get());
        });
        let other = other.join().expect("the other transaction");
        assert!(other.is_ok(), "the other transaction: {other:?}");
    });
    let rows = admin
        .prepare(&format!("SELECT count(*) AS n FROM {TBL} WHERE v = 1"))
        .all(&[])
        .expect("count");
    assert_eq!(first_i64(&rows), 0);
    admin
        .exec_ddl(&[format!("DROP TABLE IF EXISTS {TBL}")])
        .expect("mysql drop");
}
