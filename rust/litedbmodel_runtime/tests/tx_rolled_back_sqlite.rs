//! A transaction whose body catches the failure of a statement and goes on, after the database undid the
//! transaction: `transaction` fails with `transaction_rolled_back`, and nothing of it is saved. The SQLite
//! leg needs no server.
#![cfg(feature = "livedb")]

use std::cell::RefCell;

use litedbmodel_runtime::internal::{seam_run, transaction, StatementIntent, TxDialect};
use litedbmodel_runtime::{for_driver, Driver, SqliteDriver};

mod common;

use common::{first_i64, no_retry};

// @implements TX-13
const TBL: &str = "tx_rolled_back_rust";

// @verifies TX-13, TX-13-01
#[test]
fn sqlite_statement_that_ended_the_transaction_fails_and_saves_nothing() {
    common::scoped(|| {
        let driver = SqliteDriver::in_memory(&[format!(
            "CREATE TABLE {TBL} (id INTEGER PRIMARY KEY); INSERT INTO {TBL} (id) VALUES (1);"
        )])
        .expect("sqlite");
        let ctx = for_driver(&driver);
        let refused = RefCell::new(None);
        let result = transaction(&ctx, TxDialect::Sqlite, &no_retry(), |tx| {
            seam_run(
                tx,
                &format!("INSERT INTO {TBL} (id) VALUES (2)"),
                &[],
                &StatementIntent::write(),
            )?;
            let _ = seam_run(
                tx,
                &format!("INSERT OR ROLLBACK INTO {TBL} (id) VALUES (1)"),
                &[],
                &StatementIntent::write(),
            );
            *refused.borrow_mut() = seam_run(
                tx,
                &format!("INSERT INTO {TBL} (id) VALUES (3)"),
                &[],
                &StatementIntent::write(),
            )
            .err();
            Ok("saved")
        });
        let failure = result.expect_err("the transaction saved nothing");
        assert_eq!(failure.kind, "transaction_rolled_back", "{failure}");
        assert_eq!(
            refused.borrow().as_ref().map(|e| e.kind.as_str()),
            Some("transaction_rolled_back")
        );
        let rows = driver
            .prepare(&format!("SELECT count(*) AS n FROM {TBL} WHERE id > 1"))
            .all(&[])
            .expect("count");
        assert_eq!(first_i64(&rows), 0);
    });
}
