//! A transaction whose body catches the failure of a statement and goes on, after the database undid the
//! transaction: `transaction` fails with `transaction_rolled_back`, and nothing of it is saved. The PostgreSQL and MySQL
//! legs run on the live PG (:5433) and MySQL (:3307).
#![cfg(feature = "livedb")]

use litedbmodel_runtime::internal::ExecDdl;
use litedbmodel_runtime::internal::{seam_run, transaction, StatementIntent, TxDialect};
use litedbmodel_runtime::{for_driver, Driver, PostgresDriver};

mod common;

use common::{first_i64, no_retry, pg_conn_string};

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
