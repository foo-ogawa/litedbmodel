//! The text a TIMESTAMP / DATETIME column reads as (`src/livedb.rs` `pg_text` / `my_string`):
//! what the server itself writes — PostgreSQL without trailing zeros, and a TIMESTAMPTZ with the offset of the session;
//! MySQL with the digits of the column — which binds back to its row.
//!
//! Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (PG:5433 + MySQL:3307), like the other live rust suites.
#![cfg(feature = "livedb")]

mod common;

use common::{all, Ddl};
use litedbmodel_runtime::{
    blocking, for_driver, Driver, ExecutionContext, SqlFailure, StatementIntent,
    TransactionOptions, TxDialect, Value, WireValue,
};
use std::sync::Arc;

const VALUES: [&str; 4] = [
    "2024-06-01 03:00:00",
    "2024-06-01 03:00:00.5",
    "2024-06-01 03:00:00.123456",
    "2024-06-01 03:00:00.000001",
];

/// Each of `VALUES` in each of the columns `a` and `b` of `t` reads as `read(column, value)`, and finds its row by that text.
fn round_trips(d: &Arc<dyn Driver>, t: &str, marker: &str, read: impl Fn(&str, &str) -> String) {
    for col in ["a", "b"] {
        for (id, text) in VALUES.iter().enumerate() {
            let text = read(col, text);
            let rows = all(
                d.clone(),
                &format!("SELECT id, {col} FROM {t} WHERE {col} = {marker}"),
                &[Value::Str(text.to_string())],
            )
            .expect("read by the text");
            assert_eq!(rows.len(), 1, "{col} = {text}");
            let WireValue::Row(row) = &rows[0] else {
                panic!("not a row")
            };
            assert!(matches!(row.entries[0].1, WireValue::Int(n) if n == id as i64));
            match &row.entries[1].1 {
                WireValue::Str(s) => assert_eq!(*s, text, "{col}"),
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
    let d = common::pg(&common::pg_conn_string());
    let t = format!("scp_temporal_rs_{}", std::process::id());
    d.ddl(&[
        format!("CREATE TABLE {t} (id INT PRIMARY KEY, a TIMESTAMP, b TIMESTAMPTZ)"),
        rows_sql(&t, "+00"),
    ])
    .expect("pg table");
    round_trips(&(d.clone() as Arc<dyn Driver>), &t, "$1", |col, text| {
        format!("{text}{}", if col == "b" { "+00" } else { "" })
    });
    d.ddl(&[format!("DROP TABLE {t}")]).expect("drop");
}

#[test]
fn mysql_timestamps_keep_their_sub_second_digits() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let d = common::mysql(&common::mysql_url());
    let t = format!("scp_temporal_rs_{}", std::process::id());
    d.ddl(&[
        format!("CREATE TABLE {t} (id INT PRIMARY KEY, a DATETIME(6), b TIMESTAMP(6))"),
        rows_sql(&t, ""),
    ])
    .expect("mysql table");
    round_trips(
        &(d.clone() as Arc<dyn Driver>),
        &t,
        "?",
        |_, text| match text.split_once('.') {
            Some((_, digits)) => format!("{text}{}", "0".repeat(6 - digits.len())),
            None => format!("{text}.000000"),
        },
    );
    d.ddl(&[format!("DROP TABLE {t}")]).expect("drop");
}

/// A string with an offset names the same instant whichever way it is written. A TIMESTAMPTZ takes that instant;
/// a TIMESTAMP takes the wall clock and ignores the offset, as PostgreSQL reads the text itself.
#[test]
fn pg_takes_a_datetime_with_an_offset() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let d = common::pg(&common::pg_conn_string());
    let read = |sql: &str, text: &str| -> String {
        let rows = all(d.clone(), sql, &[Value::Str(text.to_string())])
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
    // Not a datetime: refused by the server, which reads the text itself.
    for text in ["2024-06-01T03:00:00+25:00", "the first of June", ""] {
        assert!(
            all(
                d.clone(),
                "SELECT $1::timestamptz AS v",
                &[Value::Str(text.to_string())]
            )
            .is_err(),
            "{text}"
        );
    }
}

/// A TIMESTAMPTZ reads as the text the server itself gives in the time zone of the session: before and after the clocks
/// change, west of UTC, with minutes in the offset, in years without and beyond the published rules, and from the
/// statement after a `SET TIME ZONE` on.
#[test]
fn pg_timestamptz_reads_as_the_servers_text_in_every_zone() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let ctx = for_driver(common::pg(&common::pg_conn_string()));
    // One second before each change of the clocks, and the change itself.
    let changes = [
        "2024-03-10 07:00:00",
        "2024-11-03 06:00:00", // New York
        "2024-03-10 05:30:00",
        "2024-11-03 04:30:00", // St. John's
        "2024-03-31 01:00:00",
        "2024-10-27 01:00:00", // London
        "2024-04-06 15:00:00",
        "2024-10-05 15:30:00", // Lord Howe: by half an hour
        "2011-12-30 10:00:00", // Apia: a day left out
    ];
    let around = changes.iter().flat_map(|at| {
        [
            format!("'{at}+00'::timestamptz - interval '1 second'"),
            format!("'{at}+00'::timestamptz"),
        ]
    });
    let far = [
        "1800-01-01 00:00:00.5+00",
        "1945-08-15 03:00:00+00",
        "2100-07-01 00:00:00.123456+00",
        "9999-12-31 23:59:59+00",
        "20000-07-01 00:00:00+00",
        "0044-03-15 12:00:00+00 BC",
        "infinity",
        "-infinity",
    ];
    let values: Vec<String> = around
        .chain(far.iter().map(|at| format!("'{at}'::timestamptz")))
        .map(|v| format!("({v})"))
        .collect();
    let sql = format!(
        "SELECT ts, ts::text AS server FROM (VALUES {}) AS t (ts)",
        values.join(", ")
    );
    let read = |ctx: &ExecutionContext| -> Result<Vec<(String, String)>, SqlFailure> {
        let rows = common::seam_execute(ctx, &sql, &[], &StatementIntent::read())?;
        Ok(rows
            .iter()
            .map(|row| match row {
                WireValue::Row(r) => match (&r.entries[0].1, &r.entries[1].1) {
                    (WireValue::Str(ts), WireValue::Str(server)) => {
                        (ts.to_string(), server.to_string())
                    }
                    _ => panic!("not text"),
                },
                _ => panic!("not a row"),
            })
            .collect())
    };
    let zones = [
        "'UTC'",
        "'Asia/Tokyo'",
        "'America/New_York'",
        "'America/St_Johns'",
        "'Europe/London'",
        "'Asia/Kolkata'",
        "'Asia/Kathmandu'",
        "'Australia/Lord_Howe'",
        "'Pacific/Apia'",
        "'Pacific/Marquesas'",
        "9",
        "-3.5",
        "INTERVAL '+05:45' HOUR TO MINUTE",
    ];
    blocking::transaction(
        &ctx,
        TxDialect::Postgres,
        &TransactionOptions::default(),
        |tx| {
            for zone in zones {
                common::seam_run(
                    tx,
                    &format!("SET LOCAL TIME ZONE {zone}"),
                    &[],
                    &StatementIntent::write(),
                )?;
                for (ts, server) in read(tx)? {
                    assert_eq!(ts, server, "in {zone}");
                }
            }
            Ok::<_, SqlFailure>(())
        },
    )
    .expect("the zones");
    // The transaction took its SET LOCAL with it.
    for (ts, server) in read(&ctx).expect("after the transaction") {
        assert_eq!(ts, server);
        assert!(
            ts.ends_with("+00") || ts.contains("infinity") || ts.ends_with("BC"),
            "{ts}"
        );
    }
}
