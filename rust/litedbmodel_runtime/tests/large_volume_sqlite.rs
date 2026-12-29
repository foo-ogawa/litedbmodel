//! The large-volume test (`large_volume.rs`) on SQLite.

use litedbmodel_runtime::SqliteDriver;

mod common;
#[path = "../../livedb_runner/src/gen/sqlite.rs"]
#[allow(dead_code, unused_parens, clippy::all)]
#[rustfmt::skip]
mod sqlite;

use common::large_volume::schema;

// @verifies CRUD-1, SQL-2, REL-1, CRUD-5, CRUD-6, GEN-2
#[test]
fn a_large_number_of_rows_and_of_values_sqlite() {
    let driver = SqliteDriver::in_memory(&schema()).expect("sqlite");
    check_large_volume!(sqlite, &driver, sqlite::usersWithPosts);
}
