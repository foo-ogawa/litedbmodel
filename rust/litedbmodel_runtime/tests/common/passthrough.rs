//! What the passthrough tests of SQLite and of the database servers share: the read, and what its row holds.

use litedbmodel_runtime::internal::{execute_sql, WireList, WireRow, WireValue};
use litedbmodel_runtime::{for_driver, with_ambient_context, Driver};

/// Read `tbl`'s columns through the `executeSQL` leaf with them as passthrough columns, and the datetime column `at`
/// once more as a datetime column reads it (`plain_at`).
// @implements GEN-12
pub fn passthrough_read(driver: &dyn Driver, tbl: &str) -> Vec<WireValue> {
    let text = |s: &str| WireValue::Str(s.to_string().into());
    let row = |pairs: Vec<(&'static str, WireValue)>| WireRow {
        entries: pairs.into_iter().map(|(k, v)| (k.into(), v)).collect(),
    };
    let columns = ["data", "label", "n", "at", "none"].map(text).to_vec();
    let cast = WireValue::Row(row(vec![
        ("bool", WireValue::Null),
        ("text", WireValue::Null),
        ("passthrough", WireValue::List(WireList { items: columns })),
    ]));
    let opts = row(vec![
        ("db", WireValue::Null),
        ("parts", WireValue::Null),
        ("guard", WireValue::Null),
        ("cast", cast),
    ]);
    let sql = format!("SELECT data, label, n, at, at AS plain_at, none FROM {tbl} ORDER BY n");
    with_ambient_context(&for_driver(driver), || {
        execute_sql(&sql, vec![], "T.find", " WHERE ", 0, 0, Some(opts))
    })
    .unwrap_or_else(|e| panic!("{}", e.message))
}

/// The rows of a table holding (0x00 0x01 0xff, 'abc', 5, a time, NULL): the bytes as base64, the text as it is, the
/// integer as its digits, the time as a datetime column reads it, and NULL as NULL.
// @implements GEN-12
pub fn check(label: &str, rows: &[WireValue]) {
    let [WireValue::Row(r)] = rows else {
        panic!("{label}: one row, got {}", rows.len())
    };
    let cell = |name: &str| {
        r.entries
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.clone())
            .unwrap()
    };
    let text = |s: &str| WireValue::Str(s.to_string().into());
    assert_eq!(cell("data"), text("AAH/"), "{label}: data");
    assert_eq!(cell("label"), text("abc"), "{label}: label");
    assert_eq!(cell("n"), text("5"), "{label}: n");
    assert!(matches!(cell("at"), WireValue::Str(_)), "{label}: at");
    assert_eq!(cell("at"), cell("plain_at"), "{label}: at");
    assert_eq!(cell("none"), WireValue::Null, "{label}: none");
}
