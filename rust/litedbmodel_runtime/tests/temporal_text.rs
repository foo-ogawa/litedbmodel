//! The text a TIMESTAMP / DATETIME column reads as (`src/livedb.rs` `pg_cell_to_wire` / `my_cell_to_wire`):
//! the UTC wall clock with the sub-second digits it holds (no trailing zero), which binds back to its row.
//!
//! Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (PG:5433 + MySQL:3307), like the other live rust suites.
#![cfg(feature = "livedb")]

mod common;

use litedbmodel_runtime::{Driver, MysqlDriver, PostgresDriver, Value, WireValue};

const VALUES: [&str; 4] = [
    "2024-06-01 03:00:00",
    "2024-06-01 03:00:00.5",
    "2024-06-01 03:00:00.123456",
    "2024-06-01 03:00:00.000001",
];

/// Each of `VALUES` in each of the columns `a` and `b` of `t` reads as itself, and finds its row.
fn round_trips(d: &dyn Driver, t: &str, marker: &str) {
    for col in ["a", "b"] {
        for (id, text) in VALUES.iter().enumerate() {
            let rows = d
                .prepare(&format!("SELECT id, {col} FROM {t} WHERE {col} = {marker}"))
                .all(&[Value::Str(text.to_string())])
                .expect("read by the text");
            assert_eq!(rows.len(), 1, "{col} = {text}");
            let WireValue::Row(row) = &rows[0] else {
                panic!("not a row")
            };
            assert!(matches!(row.entries[0].1, WireValue::Int(n) if n == id as i64));
            match &row.entries[1].1 {
                WireValue::Str(s) => assert_eq!(s, text, "{col}"),
                _ => panic!("{col} did not read as text"),
            }
        }
    }
}

fn rows_sql(t: &str, zone: &str) -> String {
    let rows: Vec<String> = VALUES
        .iter()
        .enumerate()
        .map(|(id, text)| format!("({id}, '{text}', '{text}{zone}')"))
        .collect();
    format!("INSERT INTO {t} (id, a, b) VALUES {}", rows.join(", "))
}

#[test]
fn pg_timestamps_keep_their_sub_second_digits() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let d = PostgresDriver::connect(&common::pg_conn_string()).expect("pg connect");
    let t = format!("scp_temporal_rs_{}", std::process::id());
    d.exec_ddl(&[
        format!("CREATE TABLE {t} (id INT PRIMARY KEY, a TIMESTAMP, b TIMESTAMPTZ)"),
        rows_sql(&t, "+00"),
    ])
    .expect("pg table");
    round_trips(&d, &t, "$1");
    d.exec_ddl(&[format!("DROP TABLE {t}")]).expect("drop");
}

#[test]
fn mysql_timestamps_keep_their_sub_second_digits() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let d = MysqlDriver::connect(&common::mysql_url()).expect("mysql connect");
    let t = format!("scp_temporal_rs_{}", std::process::id());
    d.exec_ddl(&[
        format!("CREATE TABLE {t} (id INT PRIMARY KEY, a DATETIME(6), b TIMESTAMP(6))"),
        rows_sql(&t, ""),
    ])
    .expect("mysql table");
    round_trips(&d, &t, "?");
    d.exec_ddl(&[format!("DROP TABLE {t}")]).expect("drop");
}
