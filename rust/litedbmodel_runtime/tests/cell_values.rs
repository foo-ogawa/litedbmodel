//! The value each column type reads as (`src/livedb.rs` `pg_value` / `my_cell_to_wire`): the one its declared type
//! has in `src/scp/coltype.ts`.
//!
//! Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (PG:5433 + MySQL:3307), like the other live rust suites.
#![cfg(feature = "livedb")]

mod common;

use litedbmodel_runtime::internal::{WireList, WireValue};
use litedbmodel_runtime::{Driver, MysqlDriver, PostgresDriver, Value};

// @implements GEN-12, COL-8
fn reads(d: &dyn Driver, cases: &[(&str, WireValue)]) {
    for (sql, want) in cases {
        let rows = d
            .prepare(&format!("SELECT {sql} AS v"))
            .all(&[])
            .unwrap_or_else(|e| panic!("{sql}: {}", e.message));
        let WireValue::Row(row) = &rows[0] else {
            panic!("not a row")
        };
        assert_eq!(&row.entries[0].1, want, "{sql}");
    }
}

// @implements GEN-12, COL-8
fn text(s: &'static str) -> WireValue {
    WireValue::Str(s.into())
}

// @implements GEN-12, COL-8
fn list(items: Vec<WireValue>) -> WireValue {
    WireValue::List(WireList { items })
}

// @verifies GEN-12, COL-8
#[test]
fn postgres_values() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let d = PostgresDriver::connect(&common::pg_conn_string()).expect("pg connect");
    reads(
        &d,
        &[
            ("500.00::numeric(12,2)", text("500.00")),
            ("0::numeric(12,2)", text("0.00")),
            ("-0.00012::numeric", text("-0.00012")),
            (
                "12345678901234567890.1234567890::numeric",
                text("12345678901234567890.1234567890"),
            ),
            ("100000000::numeric", text("100000000")),
            ("'NaN'::numeric", text("NaN")),
            ("NULL::numeric", WireValue::Null),
            (
                "(SELECT SUM(x) FROM (VALUES (1::bigint), (2)) t(x))",
                text("3"),
            ),
            ("1.1::real", WireValue::float(1.1)),
            ("'08:05:00.25'::time", text("08:05:00.25")),
            ("'{\"a\": 1.50}'::json", text("{\"a\": 1.50}")),
            ("'{\"a\": 1.50}'::jsonb", text("{\"a\": 1.50}")),
            (
                "ARRAY[1, NULL, 3]",
                list(vec![WireValue::int(1), WireValue::Null, WireValue::int(3)]),
            ),
            (
                "ARRAY['a b', 'c\"d']",
                list(vec![text("a b"), text("c\"d")]),
            ),
            (
                "ARRAY[ARRAY[1], ARRAY[2]]",
                list(vec![
                    list(vec![WireValue::int(1)]),
                    list(vec![WireValue::int(2)]),
                ]),
            ),
            ("'{}'::int[]", list(vec![])),
        ],
    );
}

/// A text finds the value it names in a column of each type: the type decides how it is sent.
// @verifies COL-8
#[test]
fn postgres_text_params() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let d = PostgresDriver::connect(&common::pg_conn_string()).expect("pg connect");
    for (ty, texts) in [
        (
            "numeric",
            &[
                "500.00",
                "-0.00012",
                "0.00",
                "12345678901234567890.1234567890",
                "100000000",
                "NaN",
            ][..],
        ),
        ("time", &["08:05:00.25", "23:59:59"][..]),
        ("jsonb", &["{\"a\": 1.50}"][..]),
        ("json", &["{\"a\": 1.50}"][..]),
    ] {
        for text in texts {
            let rows = d
                .prepare(&format!("SELECT $1::{ty} AS v"))
                .all(&[Value::Str(text.to_string())])
                .unwrap_or_else(|e| panic!("{ty} {text}: {}", e.message));
            let WireValue::Row(row) = &rows[0] else {
                panic!("not a row")
            };
            assert_eq!(
                row.entries[0].1,
                WireValue::Str(text.to_string().into()),
                "{ty}"
            );
        }
    }
    for (ty, text) in [("numeric", "1e3"), ("numeric", ""), ("time", "8 o'clock")] {
        let read = d
            .prepare(&format!("SELECT $1::{ty} AS v"))
            .all(&[Value::Str(text.into())]);
        assert!(read.is_err(), "{ty} {text:?}");
    }
}

// @verifies GEN-12, COL-8
#[test]
fn mysql_values() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let d = MysqlDriver::connect(&common::mysql_url()).expect("mysql connect");
    reads(
        &d,
        &[
            ("CAST(500 AS DECIMAL(12,2))", text("500.00")),
            ("CAST('08:05:00.25' AS TIME(2))", text("08:05:00.25")),
            ("CAST('-26:00:01' AS TIME)", text("-26:00:01")),
            ("CAST('{\"a\": 1.5}' AS JSON)", text("{\"a\": 1.5}")),
        ],
    );
}

/// An `inet`, a `cidr`, a `macaddr`, an `interval`, a bit string, an `hstore` and a range read as the text the server
/// writes for them, and a `bytea` as the base64 text of its bytes.
// @verifies GEN-12-2
#[test]
fn postgres_columns_of_no_declared_type_read_as_text() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let d = PostgresDriver::connect(&common::pg_conn_string()).expect("pg connect");
    let cell = |sql: String| -> Vec<WireValue> {
        let rows = d
            .prepare(&sql)
            .all(&[])
            .unwrap_or_else(|e| panic!("{sql}: {}", e.message));
        let WireValue::Row(row) = &rows[0] else {
            panic!("not a row")
        };
        row.entries.iter().map(|(_, v)| v.clone()).collect()
    };
    d.prepare("CREATE EXTENSION IF NOT EXISTS hstore")
        .run(&[])
        .expect("the hstore extension");
    for value in [
        "'10.0.0.1'::inet",
        "'10.1.2.3/8'::inet",
        "'::1'::inet",
        "'2001:db8::1/64'::inet",
        "'::ffff:10.0.0.1'::inet",
        // The IPv6 addresses PostgreSQL writes with a dotted tail, and ones beside them that it does not.
        "'::10.0.0.1'::inet",
        "'::0.1.0.0/96'::inet",
        "'::'::inet",
        "'::2'::inet",
        "'::ffff:0:0'::inet",
        "'64:ff9b::10.0.0.1'::inet",
        "'1.2.3.4/0'::inet",
        "'10.0.0.0/8'::cidr",
        "'10.0.0.1/32'::cidr",
        "'2001:db8::/32'::cidr",
        "'::10.0.0.0/104'::cidr",
        "'08:00:2b:01:02:03'::macaddr",
        "'08:00:2b:01:02:03:04:05'::macaddr8",
        "B'101'::bit(3)",
        "B'1'::varbit",
        "B''::varbit",
        "B'111111110000000010'::varbit",
        "''::hstore",
        "'a=>1, b=>NULL'::hstore",
        r#"'"q\"uote" => "back\\slash", "" => ""'::hstore"#,
        "'0'::interval",
        "'1 day'::interval",
        "'-1 days'::interval",
        "'1 year 2 mons -3 days 04:05:06.7'::interval",
        "'-1 year -2 mons 3 days -00:00:00.000001'::interval",
        "'100:00:00'::interval",
        "'-00:00:01'::interval",
        "'[1,3)'::int4range",
        "'empty'::int8range",
        "'(,5.50]'::numrange",
        "'[2026-01-01,2026-02-01)'::daterange",
        "'[2026-01-01 10:00:00.5,)'::tsrange",
        "'[2026-01-01 10:00:00+00,2026-01-02 10:00:00+00]'::tstzrange",
    ] {
        // format() writes what the type's output function writes; a cast to text can differ (inet::text).
        let got = cell(format!("SELECT {value} AS v, format('%s', {value}) AS t"));
        assert_eq!(got[0], got[1], "{value}");
    }
    assert_eq!(
        cell("SELECT '\\x6162'::bytea AS a, '\\xff'::bytea AS b, ''::bytea AS c".to_string()),
        vec![text("YWI="), text("/w=="), text("")]
    );
    assert_eq!(
        cell("SELECT ARRAY['\\xff'::bytea, NULL] AS v, ARRAY['10.0.0.0/8'::cidr] AS w".to_string()),
        vec![
            list(vec![text("/w=="), WireValue::Null]),
            list(vec![text("10.0.0.0/8")])
        ]
    );
    assert_eq!(
        cell("SELECT ARRAY['1 day'::interval, NULL] AS v".to_string()),
        vec![list(vec![text("1 day"), WireValue::Null])]
    );
}

/// A type the driver has no text of fails, and the failure names the column. rust/litedbmodel_runtime/src/livedb.rs@a93f47ca
/// line 857: "postgres read col <name>".
// @verifies GEN-12-2
#[test]
fn a_postgres_column_of_a_type_with_no_text_form_fails_with_its_name() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let d = PostgresDriver::connect(&common::pg_conn_string()).expect("pg connect");
    for value in ["'(1,2)'::point", "'{[1,3)}'::int4multirange"] {
        let failure = d
            .prepare(&format!("SELECT 1 AS id, {value} AS payload"))
            .all(&[])
            .map(|_| ())
            .expect_err(value);
        assert!(
            failure.message.contains("postgres read col payload"),
            "{value}: {failure}"
        );
    }
}

/// A read of two `money` columns with nulls gives each row its own texts, and a `money` and a list of them are bound.
// @verifies GEN-12, COL-8
#[test]
fn postgres_money() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let d = PostgresDriver::connect(&common::pg_conn_string()).expect("pg connect");
    let rows = d
        .prepare("SELECT a, n, b FROM (VALUES (1.50::money, 1, NULL::money), (NULL, 2, 2::money), ('-1.25'::money, 3, 1234.5::money)) t(a, n, b) ORDER BY n")
        .all(&[])
        .expect("read money");
    let got: Vec<Vec<WireValue>> = rows
        .iter()
        .map(|row| match row {
            WireValue::Row(r) => r.entries.iter().map(|(_, v)| v.clone()).collect(),
            _ => panic!("not a row"),
        })
        .collect();
    assert_eq!(
        got,
        vec![
            vec![text("$1.50"), WireValue::int(1), WireValue::Null],
            vec![WireValue::Null, WireValue::int(2), text("$2.00")],
            vec![text("-$1.25"), WireValue::int(3), text("$1,234.50")],
        ]
    );
    let bound = d
        .prepare("SELECT ($1::money = ANY($2::money[]))::text AS v")
        .all(&[
            Value::Str("$1,234.50".into()),
            Value::Arr(vec![
                Value::Str("$0.00".into()),
                Value::Null,
                Value::Str("$1,234.50".into()),
            ]),
        ])
        .expect("bind money");
    let WireValue::Row(row) = &bound[0] else {
        panic!("not a row")
    };
    assert_eq!(row.entries[0].1, text("true"));
}
