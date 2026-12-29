//! A list a generated write sends to MySQL: every number of it is stored as it is. MySQL reads a fraction out of a JSON number
//! to about 16 digits, so the driver sends its digits as a text. The statements are the TS compiler's own mysql output.
//!
//! Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (MySQL:3307), like the other live rust suites.
#![cfg(feature = "livedb")]

mod common;

use litedbmodel_runtime::{Driver, MysqlDriver, Value, WireValue};

#[test]
fn mysql_list_keeps_every_number() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let d = MysqlDriver::connect(&common::mysql_url()).expect("mysql connect");
    let t = format!("scp_numbers_rs_{}", std::process::id());
    d.exec_ddl(&[
        format!("DROP TABLE IF EXISTS {t}"),
        format!("CREATE TABLE {t} (id INT PRIMARY KEY, d DOUBLE)"),
    ])
    .expect("mysql table");
    let mut values: Vec<f64> = (1..=2000)
        .map(|i| f64::from(i) * 0.6180339887498949 % 1.0)
        .collect();
    values.extend([3.0, 1e20, 1e300, 1e-30, 5e-324, -0.1]);
    let rows = Value::Arr(
        values
            .iter()
            .enumerate()
            .map(|(i, v)| {
                Value::Obj(vec![
                    ("d".into(), Value::Float(*v)),
                    ("id".into(), Value::Int(i as i64)),
                ])
            })
            .collect(),
    );
    let saved = || -> Vec<f64> {
        let rows = d
            .prepare(&format!("SELECT d FROM {t} ORDER BY id"))
            .all(&[])
            .expect("mysql read");
        rows.iter()
            .map(|r| match r {
                WireValue::Row(r) => match &r.entries[0].1 {
                    WireValue::Float(f) => *f,
                    _ => panic!("not a float"),
                },
                _ => panic!("not a row"),
            })
            .collect()
    };
    let write = |sql: String, params: &[Value]| {
        d.prepare(&sql).run(params).expect("mysql write");
    };
    write(format!("INSERT INTO {t} (d, id) SELECT JSON_UNQUOTE(jt.d), JSON_UNQUOTE(jt.id) FROM JSON_TABLE(?, '$[*]' COLUMNS(d JSON PATH '$.d', id JSON PATH '$.id')) jt"), std::slice::from_ref(&rows));
    let inserted = saved();
    write(format!("UPDATE {t} SET d = 0"), &[]);
    write(format!("UPDATE {t} AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', d DOUBLE PATH '$.d')) AS v ON u.id = v.id SET u.d = v.d"), std::slice::from_ref(&rows));
    let updated = saved();
    let list = Value::Arr(values.iter().map(|v| Value::Float(*v)).collect());
    let found = d
        .prepare(&format!("SELECT id FROM {t} WHERE d IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DOUBLE PATH '$')) jt)"))
        .all(&[list])
        .expect("mysql read by a list")
        .len();
    d.exec_ddl(&[format!("DROP TABLE IF EXISTS {t}")])
        .expect("mysql drop");
    assert_eq!(inserted, values, "insert");
    assert_eq!(updated, values, "update");
    assert_eq!(found, values.len(), "read by a list");
}
