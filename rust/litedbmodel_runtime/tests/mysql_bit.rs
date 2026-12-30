//! A MySQL BIT(1) column declared boolean, and a BIT(n) column declared an integer, hold the value that is read and
//! written.
//!
//! Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (MySQL:3307), like the other live rust suites.
#![cfg(feature = "livedb")]

mod common;

use litedbmodel_runtime::internal::ExecDdl;
use litedbmodel_runtime::internal::{execute_sql, write_sql, WireList, WireRow, WireValue};
use litedbmodel_runtime::{
    for_driver, with_ambient_context, with_ambient_transaction, Driver, MysqlDriver,
};

// @implements COL-8
const GATE: &str = "LITEDBMODEL_TX_ISOLATION";

// @implements COL-8
fn driver(t: &str) -> MysqlDriver {
    common::require_live_db(GATE);
    let d = MysqlDriver::connect(&common::mysql_url()).expect("mysql connect");
    d.exec_ddl(&[
        format!("DROP TABLE IF EXISTS {t}"),
        format!("CREATE TABLE {t} (id INT PRIMARY KEY, flag BIT(1), bits BIT(8), wide BIT(64))"),
        format!(
            "INSERT INTO {t} VALUES (1, b'1', 5, {}), (2, b'0', 0, 0), (3, NULL, NULL, NULL)",
            i64::MAX
        ),
    ])
    .expect("mysql table");
    d
}

/// The `opts` of a statement whose `flag` is declared boolean.
// @implements COL-8
fn casts() -> WireRow {
    let row = |entries: Vec<(&'static str, WireValue)>| WireRow {
        entries: entries.into_iter().map(|(k, v)| (k.into(), v)).collect(),
    };
    let flag = WireValue::List(WireList {
        items: vec![WireValue::Str("flag".into())],
    });
    row(vec![
        ("db", WireValue::Null),
        ("parts", WireValue::Null),
        ("guard", WireValue::Null),
        ("cast", WireValue::Row(row(vec![("bool", flag)]))),
    ])
}

// @implements COL-8
fn read(d: &MysqlDriver, sql: &str) -> Result<Vec<Vec<WireValue>>, String> {
    let ctx = for_driver(d);
    let rows = with_ambient_context(&ctx, || {
        execute_sql(sql, vec![], "", "", 0, 0, Some(casts()))
    })
    .map_err(|e| format!("{e:?}"))?;
    Ok(rows
        .into_iter()
        .map(|r| match r {
            WireValue::Row(r) => r.entries.into_iter().map(|(_, v)| v).collect(),
            _ => panic!("not a row"),
        })
        .collect())
}

// @verifies COL-8
#[test]
fn bit_columns_are_read_as_the_values_they_hold() {
    let t = format!("scp_bit_rs_{}", std::process::id());
    let d = driver(&t);
    let rows = read(&d, &format!("SELECT * FROM {t} ORDER BY id")).expect("read");
    let int = WireValue::Int;
    let want = vec![
        vec![int(1), WireValue::Bool(true), int(5), int(i64::MAX)],
        vec![int(2), WireValue::Bool(false), int(0), int(0)],
        vec![int(3), WireValue::Null, WireValue::Null, WireValue::Null],
    ];
    assert!(rows == want);
    d.exec_ddl(&[format!("DROP TABLE {t}")]).expect("drop");
}

// @verifies COL-8
#[test]
fn a_bit_column_past_the_int_range_fails() {
    let t = format!("scp_bitwide_rs_{}", std::process::id());
    let d = driver(&t);
    d.exec_ddl(&[format!(
        "UPDATE {t} SET wide = b'{}' WHERE id = 1",
        "1".repeat(64)
    )])
    .expect("update");
    let shown = read(&d, &format!("SELECT wide FROM {t} WHERE id = 1")).expect_err("a failure");
    assert!(
        shown.contains("col wide: a BIT value is outside the int range"),
        "{shown}"
    );
    assert!(!shown.contains("18446744073709551615"), "{shown}");
    d.exec_ddl(&[format!("DROP TABLE {t}")]).expect("drop");
}

// @verifies COL-8
#[test]
fn bit_columns_are_written_as_the_values_given() {
    let t = format!("scp_bitwrite_rs_{}", std::process::id());
    let d = driver(&t);
    let ctx = for_driver(&d);
    with_ambient_context(&ctx, || {
        with_ambient_transaction(&ctx, || {
            let values = vec![
                WireValue::Int(4),
                WireValue::Bool(true),
                WireValue::Int(7),
                WireValue::Int(i64::MAX),
            ];
            write_sql(
                &format!("INSERT INTO {t} VALUES (?, ?, ?, ?)"),
                values,
                "",
                "",
                0,
                0,
                None,
            )
        })
    })
    .expect("insert");
    let saved = d
        .prepare(&format!(
            "SELECT flag + 0, bits + 0, CAST(wide + 0 AS SIGNED) FROM {t} WHERE id = 4"
        ))
        .all(&[])
        .expect("read");
    let WireValue::Row(r) = &saved[0] else {
        panic!("not a row")
    };
    let cells: Vec<WireValue> = r.entries.iter().map(|(_, v)| v.clone()).collect();
    assert!(
        cells
            == vec![
                WireValue::Int(1),
                WireValue::Int(7),
                WireValue::Int(i64::MAX)
            ]
    );
    d.exec_ddl(&[format!("DROP TABLE {t}")]).expect("drop");
}
