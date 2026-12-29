//! A whole float past the i64 range is the same value on SQLite whether it is written alone, in a list of rows, or
//! compared in a list.

use litedbmodel_runtime::generated::{run_in_transaction, BehaviorError};
use litedbmodel_runtime::internal::{write_sql, WireList, WireRow, WireValue};
use litedbmodel_runtime::{for_driver, with_ambient_context, SqliteDriver};

// 2^63 is the least whole float no i64 holds.
const VALUES: [f64; 3] = [1e21, -1e21, 9_223_372_036_854_775_808.0];

fn list(items: Vec<WireValue>) -> WireValue {
    WireValue::List(WireList { items })
}

fn run(sql: &str, params: Vec<WireValue>) -> i64 {
    run_in_transaction(
        || write_sql(sql, params.clone(), "", "", 0, 0, None).map_err(BehaviorError::op_failed),
        None,
        None,
    )
    .expect(sql)
    .expect(sql)
}

// @verifies SQL-2, COL-3
#[test]
fn a_large_whole_float_is_the_same_by_list_and_alone_on_sqlite() {
    let driver = SqliteDriver::in_memory(&[]).unwrap();
    with_ambient_context(&for_driver(&driver), || {
        run(
            "CREATE TABLE alone (id INTEGER PRIMARY KEY, f REAL)",
            vec![],
        );
        run(
            "CREATE TABLE together (id INTEGER PRIMARY KEY, f REAL)",
            vec![],
        );
        for (i, f) in VALUES.iter().enumerate() {
            run(
                "INSERT INTO alone (id, f) VALUES (?, ?)",
                vec![WireValue::Int(i as i64), WireValue::Float(*f)],
            );
        }
        let rows = VALUES.iter().enumerate().map(|(i, f)| {
            let entries = vec![
                ("id".into(), WireValue::Int(i as i64)),
                ("f".into(), WireValue::Float(*f)),
            ];
            WireValue::Row(WireRow { entries })
        });
        run(
            "INSERT INTO together (id, f) SELECT json_extract(value, '$.id'), json_extract(value, '$.f') FROM json_each(?)",
            vec![list(rows.collect())],
        );
        let same = "UPDATE alone SET f = f WHERE f = (SELECT f FROM together WHERE together.id = alone.id)";
        assert_eq!(run(same, vec![]), 3, "written together and alone");
        let found = "UPDATE alone SET f = f WHERE f IN (SELECT value FROM json_each(?))";
        let values = list(VALUES.map(WireValue::Float).to_vec());
        assert_eq!(run(found, vec![values]), 3, "found by a list");
    });
}
