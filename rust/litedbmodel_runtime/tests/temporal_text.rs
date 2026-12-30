//! The text a TIMESTAMP / DATETIME column reads as (`src/livedb.rs` `pg_cell_to_wire` / `my_cell_to_wire`):
//! the wall clock with the sub-second digits the server writes in its own text form, and a TIMESTAMPTZ's offset,
//! which binds back to its row. PostgreSQL writes the digits it holds (no trailing zero); MySQL writes the digits the
//! column is declared with (`DATETIME(3)`: three, trailing zeros included; `DATETIME`: none), as the TypeScript driver
//! reads them.
//!
//! Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (PG:5433 + MySQL:3307), like the other live rust suites.
#![cfg(feature = "livedb")]

mod common;

use litedbmodel_runtime::internal::ExecDdl;
use litedbmodel_runtime::internal::WireValue;
use litedbmodel_runtime::{Driver, MysqlDriver, PostgresDriver, Value};

// @implements GEN-12, COL-8
const VALUES: [&str; 4] = [
    "2024-06-01 03:00:00",
    "2024-06-01 03:00:00.5",
    "2024-06-01 03:00:00.123456",
    "2024-06-01 03:00:00.000001",
];

/// `text` as a MySQL column of `digits` fractional digits reads it (PostgreSQL: `None`, as written).
// @implements GEN-12
fn read_as(text: &str, digits: Option<usize>) -> String {
    let Some(n) = digits else {
        return text.to_string();
    };
    let (base, fraction) = text.split_once('.').unwrap_or((text, ""));
    if n == 0 {
        return base.to_string();
    }
    format!("{base}.{fraction:0<n$}")
}

/// Each of `VALUES` in each of the columns `a` and `b` of `t` reads as itself — `b` with `zone` after it — and finds
/// its row.
// @implements GEN-12, COL-8
fn round_trips(d: &dyn Driver, t: &str, marker: &str, zone: &str, digits: Option<usize>) {
    for (col, zone) in [("a", ""), ("b", zone)] {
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
                WireValue::Str(s) => {
                    assert_eq!(s, &format!("{}{zone}", read_as(text, digits)), "{col}")
                }
                _ => panic!("{col} did not read as text"),
            }
        }
    }
}

// @implements GEN-12, COL-8
fn rows_sql(t: &str, zone: &str) -> String {
    let rows: Vec<String> = VALUES
        .iter()
        .enumerate()
        .map(|(id, text)| format!("({id}, '{text}', '{text}{zone}')"))
        .collect();
    format!("INSERT INTO {t} (id, a, b) VALUES {}", rows.join(", "))
}

// @verifies GEN-12, COL-8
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
    round_trips(&d, &t, "$1", "+00", None);
    d.exec_ddl(&[format!("DROP TABLE {t}")]).expect("drop");
}

// @verifies GEN-12, COL-8
#[test]
fn mysql_timestamps_read_with_the_digits_of_their_column() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let d = MysqlDriver::connect(&common::mysql_url()).expect("mysql connect");
    let t = format!("scp_temporal_rs_{}", std::process::id());
    let t3 = format!("{t}_3");
    // Values a DATETIME(3) holds exactly, in a DATETIME(3) and a DATETIME (no fraction) column.
    let coarse = [
        "2024-06-01 03:00:00",
        "2024-06-01 03:00:00.5",
        "2024-06-01 03:00:00.123",
    ];
    let coarse_rows: Vec<String> = coarse
        .iter()
        .enumerate()
        .map(|(id, text)| format!("({id}, '{text}', '{}')", text.split('.').next().unwrap()))
        .collect();
    d.exec_ddl(&[
        format!("CREATE TABLE {t} (id INT PRIMARY KEY, a DATETIME(6), b TIMESTAMP(6))"),
        rows_sql(&t, ""),
        format!("CREATE TABLE {t3} (id INT PRIMARY KEY, c DATETIME(3), d DATETIME)"),
        format!(
            "INSERT INTO {t3} (id, c, d) VALUES {}",
            coarse_rows.join(", ")
        ),
    ])
    .expect("mysql tables");
    round_trips(&d, &t, "?", "", Some(6));
    for (id, text) in coarse.iter().enumerate() {
        for (col, digits) in [("c", 3), ("d", 0)] {
            let probe = if digits == 0 {
                text.split('.').next().unwrap()
            } else {
                text
            };
            // MySQL gives the length of a column of a CTE otherwise than that of a table.
            let read = format!("SELECT id, {col} FROM {t3} WHERE {col} = ? AND id = {id}");
            for sql in [
                read.clone(),
                format!("WITH q AS ({read}) SELECT id, {col} FROM q"),
            ] {
                let rows = d
                    .prepare(&sql)
                    .all(&[Value::Str(probe.to_string())])
                    .expect("read by the text");
                assert_eq!(rows.len(), 1, "{col} = {probe}");
                let WireValue::Row(row) = &rows[0] else {
                    panic!("not a row")
                };
                assert!(
                    matches!(&row.entries[1].1, WireValue::Str(s) if *s == read_as(probe, Some(digits))),
                    "{col} = {probe}"
                );
            }
        }
    }
    d.exec_ddl(&[format!("DROP TABLE {t}"), format!("DROP TABLE {t3}")])
        .expect("drop");
}

/// A string with an offset names the same instant whichever way it is written. A TIMESTAMPTZ takes that instant;
/// a TIMESTAMP takes the wall clock and ignores the offset, as PostgreSQL reads the text itself.
// @verifies COL-8
#[test]
fn pg_takes_a_datetime_with_an_offset() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let d = PostgresDriver::connect(&common::pg_conn_string()).expect("pg connect");
    let read = |sql: &str, text: &str| -> String {
        let rows = d
            .prepare(sql)
            .all(&[Value::Str(text.to_string())])
            .unwrap_or_else(|e| panic!("{text}: {e:?}"));
        let WireValue::Row(row) = &rows[0] else {
            panic!("not a row")
        };
        match &row.entries[0].1 {
            WireValue::Str(s) => s.to_string(),
            _ => panic!("not text"),
        }
    };
    for (text, instant, wall) in [
        (
            "2024-06-01T03:00:00Z",
            "2024-06-01 03:00:00",
            "2024-06-01 03:00:00",
        ),
        (
            "2024-06-01T03:00:00.250Z",
            "2024-06-01 03:00:00.25",
            "2024-06-01 03:00:00.25",
        ),
        (
            "2024-06-01T12:00:00+09:00",
            "2024-06-01 03:00:00",
            "2024-06-01 12:00:00",
        ),
        (
            "2024-05-31 23:00:00-04",
            "2024-06-01 03:00:00",
            "2024-05-31 23:00:00",
        ),
        (
            "2024-06-01 08:30:00.5+0530",
            "2024-06-01 03:00:00.5",
            "2024-06-01 08:30:00.5",
        ),
        (
            "2024-06-01T03:00:00",
            "2024-06-01 03:00:00",
            "2024-06-01 03:00:00",
        ),
        (
            "2024-06-01 03:00:00",
            "2024-06-01 03:00:00",
            "2024-06-01 03:00:00",
        ),
        ("2024-06-01", "2024-06-01 00:00:00", "2024-06-01 00:00:00"),
    ] {
        assert_eq!(
            read("SELECT $1::timestamptz AS v", text),
            format!("{instant}+00"),
            "{text} as timestamptz"
        );
        assert_eq!(
            read("SELECT $1::timestamp AS v", text),
            wall,
            "{text} as timestamp"
        );
        assert_eq!(
            read(
                &format!("SELECT ('{text}'::timestamp)::text AS v WHERE $1::text <> ''"),
                text
            ),
            wall,
            "the server's own reading"
        );
    }
    // Not a datetime: refused, never read as another one
    for text in [
        "2024-06-01T03:00:00+25:00",
        "2024-06-01T03:00",
        "yesterday",
        "",
    ] {
        assert!(
            d.prepare("SELECT $1::timestamptz AS v")
                .all(&[Value::Str(text.to_string())])
                .is_err(),
            "{text}"
        );
    }
}
