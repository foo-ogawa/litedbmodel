//! LIVE-DB (PG:5433, MySQL:3307): reads of no row to 50,000, lists of 20,000 values, and writes of 20,000 rows, with the generated
//! entries (`test/fixtures/large-volume.sql`).

#![cfg(feature = "livedb")]

use litedbmodel_runtime::internal::ExecDdl;
use litedbmodel_runtime::{MysqlDriver, PostgresDriver};

mod common;
#[path = "../../livedb_runner/src/gen/mysql.rs"]
#[allow(dead_code, unused_parens, clippy::all)]
#[rustfmt::skip]
mod mysql;
#[path = "../../livedb_runner/src/gen/postgres.rs"]
#[allow(dead_code, unused_parens, clippy::all)]
#[rustfmt::skip]
mod postgres;

use common::large_volume::schema;
use common::{mysql_url, pg_conn_string, require_live_db};

// @verifies CRUD-1, SQL-2, REL-1, CRUD-5, CRUD-6, GEN-2
#[test]
fn a_large_number_of_rows_and_of_values_on_postgres() {
    require_live_db("LITEDBMODEL_LIVEDB");
    let driver = PostgresDriver::connect(&pg_conn_string()).expect("pg connect");
    driver.exec_ddl(&schema()).expect("DDL");
    check_large_volume!(postgres, &driver, postgres::usersWithPosts);
    driver.exec_ddl(&schema()[..4]).expect("DDL");
}

// @verifies CRUD-1, SQL-2, REL-1, CRUD-5, CRUD-6, GEN-2
#[test]
fn a_large_number_of_rows_and_of_values_on_mysql() {
    require_live_db("LITEDBMODEL_LIVEDB");
    let driver = MysqlDriver::connect(&mysql_url()).expect("mysql connect");
    driver.exec_ddl(&schema()).expect("DDL");
    // Without the tags of the posts: a prepared statement of MySQL takes 65,535 keys at most.
    check_large_volume!(mysql, &driver, || mysql::usersWithPostsByIds(
        (1..=LIST).collect()
    ));
    driver.exec_ddl(&schema()[..4]).expect("DDL");
}
