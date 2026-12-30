//! Passthrough columns (`CastColumns.passthrough`) on SQLite; the database servers are in `passthrough.rs`.

mod common;

use common::passthrough::{check, passthrough_read};
use litedbmodel_runtime::SqliteDriver;

// @verifies GEN-12
#[test]
fn passthrough_columns_sqlite() {
    let driver = SqliteDriver::in_memory(
        &[
            "CREATE TABLE pt (data BLOB, label TEXT, n INTEGER, at DATETIME, none BLOB)",
            "INSERT INTO pt VALUES (X'0001FF', 'abc', 5, '2024-06-15 10:30:00', NULL)",
        ]
        .map(String::from),
    )
    .expect("sqlite");
    check("sqlite", &passthrough_read(&driver, "pt"));
}
