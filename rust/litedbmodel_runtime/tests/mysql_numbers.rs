//! MySQL takes the records of a batch write and the values of a list as ONE JSON text. A value is stored, and found,
//! as it was written: each statement below is one the TS generator makes, run through the leaf a generated module
//! calls.
//!
//! Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (MySQL:3307), like the other live rust suites.
#![cfg(feature = "livedb")]

mod common;

use litedbmodel_runtime::generated::BehaviorError;
use litedbmodel_runtime::internal::ExecDdl;
use litedbmodel_runtime::internal::{execute_sql, write_sql, WireList, WireRow, WireValue};
use litedbmodel_runtime::{
    for_driver, with_ambient_context, with_ambient_transaction, MysqlDriver,
};

// @implements SQL-2
const GATE: &str = "LITEDBMODEL_TX_ISOLATION";

/// MySQL rounds the second when it reads it out of JSON as a number.
// @implements SQL-2
const FRACTIONS: [f64; 6] = [
    0.30000000000000004,
    123456789012345.67,
    0.3333333333333333,
    -1.5,
    1e-7,
    1e25,
];

// @implements SQL-2
fn driver(t: &str) -> MysqlDriver {
    common::require_live_db(GATE);
    let d = MysqlDriver::connect(&common::mysql_url()).expect("mysql connect");
    d.exec_ddl(&[
        format!("DROP TABLE IF EXISTS {t}"),
        format!("CREATE TABLE {t} (id INT PRIMARY KEY, d DOUBLE)"),
    ])
    .expect("mysql table");
    d
}

// @implements SQL-2
fn list(items: Vec<WireValue>) -> WireValue {
    WireValue::List(WireList { items })
}

// @implements SQL-2
fn records(values: &[f64]) -> WireValue {
    list(
        values
            .iter()
            .enumerate()
            .map(|(i, v)| {
                WireValue::Row(WireRow {
                    entries: vec![
                        ("id".into(), WireValue::Int(i as i64)),
                        ("d".into(), WireValue::Float(*v)),
                    ],
                })
            })
            .collect(),
    )
}

// @implements SQL-2
fn insert(d: &MysqlDriver, t: &str, values: &[f64]) -> Result<i64, BehaviorError> {
    let sql = format!("INSERT INTO {t} (id, d) SELECT jt.id, jt.d FROM JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', d DOUBLE PATH '$.d')) jt");
    let ctx = for_driver(d);
    with_ambient_context(&ctx, || {
        with_ambient_transaction(&ctx, || {
            write_sql(&sql, vec![records(values)], "", "", 0, 0, None)
        })
    })
}

// @implements SQL-2
fn read(d: &MysqlDriver, sql: &str, params: Vec<WireValue>) -> Vec<WireValue> {
    let ctx = for_driver(d);
    with_ambient_context(&ctx, || execute_sql(sql, params, "", "", 0, 0, None)).expect("read")
}

// @verifies SQL-2
#[test]
fn a_batch_and_a_list_keep_every_digit() {
    let t = format!("scp_numbers_rs_{}", std::process::id());
    let d = driver(&t);
    insert(&d, &t, &FRACTIONS).expect("insert");
    let saved: Vec<f64> = read(&d, &format!("SELECT d FROM {t} ORDER BY id"), vec![])
        .iter()
        .map(|row| match row {
            WireValue::Row(r) => match r.entries[0].1 {
                WireValue::Float(f) => f,
                ref other => panic!("not a float: {other:?}"),
            },
            other => panic!("not a row: {other:?}"),
        })
        .collect();
    assert_eq!(saved, FRACTIONS);
    let found = read(
        &d,
        &format!("SELECT id FROM {t} WHERE d IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DOUBLE PATH '$')) jt)"),
        vec![list(FRACTIONS.iter().map(|v| WireValue::Float(*v)).collect())],
    );
    assert_eq!(found.len(), FRACTIONS.len());
    d.exec_ddl(&[format!("DROP TABLE {t}")]).expect("drop");
}

// @verifies SQL-2
#[test]
fn a_batch_with_nan_or_an_infinity_fails() {
    let t = format!("scp_nan_rs_{}", std::process::id());
    let d = driver(&t);
    for v in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        assert!(insert(&d, &t, &[1.5, v]).is_err(), "a batch with {v}");
    }
    assert!(read(&d, &format!("SELECT id FROM {t}"), vec![]).is_empty());
    d.exec_ddl(&[format!("DROP TABLE {t}")]).expect("drop");
}
