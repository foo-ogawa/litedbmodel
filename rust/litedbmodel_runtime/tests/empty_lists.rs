//! LIVE-DB (PG:5433): the `executeSQL` leaf with a list that has no values.

#![cfg(feature = "livedb")]

use litedbmodel_runtime::generated::{_Pair, tuples};
use litedbmodel_runtime::internal::{execute_sql, WireList, WireValue};
use litedbmodel_runtime::{for_driver, with_ambient_context, PostgresDriver};

mod common;

use common::{pg_conn_string, require_live_db};

// @implements CRUD-7, COND-10-1, REL-5
const GATE: &str = "LITEDBMODEL_LIVEDB";

/// The rows `sql` returns for `params`.
// @implements CRUD-7, COND-10-1, REL-5
fn rows(sql: &str, params: Vec<WireValue>) -> Vec<WireValue> {
    let driver = PostgresDriver::connect(&pg_conn_string()).expect("pg connect");
    let ctx = for_driver(&driver);
    with_ambient_context(&ctx, || execute_sql(sql, params, "", "", 0, 0, None))
        .unwrap_or_else(|e| panic!("{}", e.message))
}

// @verifies REL-5, REL-5-01
#[test]
fn a_composite_key_relation_with_no_key_is_empty() {
    require_live_db(GATE);
    const SQL: &str =
        "SELECT k.key0 AS tenant_id, k.key1 AS id FROM (SELECT (_t->>0)::int AS key0, \
                       (_t->>1)::int AS key1 FROM json_array_elements(?::json) AS _t) AS k";
    let none: Vec<_Pair<i64, i64>> = Vec::new();
    let keys = tuples(none).unwrap_or_else(|e| panic!("{}", e.message));
    assert!(rows(SQL, vec![WireValue::Str(keys.into())]).is_empty());
}

// @verifies COND-10-1, SQL-2
#[test]
fn any_of_no_declared_type_takes_an_empty_list_against_an_integer_column() {
    require_live_db(GATE);
    const SQL: &str = "SELECT id FROM (VALUES (1)) AS t (id) WHERE id = ANY(?)";
    assert!(rows(SQL, vec![WireValue::List(WireList { items: vec![] })]).is_empty());
}

/// README.md@a93f47ca lines 664-666: the functions called in place of the JSONB operators with a question mark.
// @verifies SQL-1-1
#[test]
fn the_functions_of_the_jsonb_operators_with_a_question_mark_run() {
    require_live_db(GATE);
    const DOCS: &str = r#"SELECT doc FROM (VALUES ('{"a": 1, "b": 2}'::jsonb), ('{"b": 1}'::jsonb), ('{"c": 1}'::jsonb)) AS t (doc)"#;
    for (condition, keys, want) in [
        ("jsonb_exists(doc, ?)", vec!["a"], 1),
        ("jsonb_exists_any(doc, ARRAY[?, ?])", vec!["a", "c"], 2),
        ("jsonb_exists_all(doc, ARRAY[?, ?])", vec!["a", "b"], 1),
    ] {
        let params = keys.iter().map(|k| WireValue::Str((*k).into())).collect();
        let found = rows(&format!("{DOCS} WHERE {condition}"), params);
        assert_eq!(found.len(), want, "{condition}");
    }
}
