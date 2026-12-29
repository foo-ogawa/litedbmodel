//! A PostgreSQL BIT(1) column declared boolean, and a BIT(n) column declared an integer, are read as the value the bits
//! hold; one declared a text is its digits.
//!
//! Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (PG:5433), like the other live rust suites.
#![cfg(feature = "livedb")]

mod common;

use litedbmodel_runtime::generated::{query, BehaviorError, Field, Reader, State};
use litedbmodel_runtime::internal::ExecDdl;
use litedbmodel_runtime::{
    create_middleware, for_driver, use_middleware, with_ambient_context, with_middleware_scope,
    PostgresDriver, SqlHookFn, SqlNext, Value,
};

// @implements COL-8
const fn field(name: &'static str, kind: &'static str, children: &'static [Field]) -> Field {
    Field {
        name,
        kind,
        nullable: true,
        optional: false,
        children,
    }
}

// @implements COL-8
type Row = (
    Result<bool, State>,
    Result<i64, State>,
    Result<i64, State>,
    Result<String, State>,
);

// @implements COL-8
fn read(d: &PostgresDriver, columns: &str, from: &str) -> Result<Vec<Row>, BehaviorError> {
    const FIELDS: &[Field] = &[
        field("flag", "bool", &[]),
        field("bits", "int", &[]),
        field("wide", "int", &[]),
        field("text", "string", &[]),
    ];
    with_ambient_context(&for_driver(d), || {
        let sql = format!("SELECT {columns} FROM {from}");
        query(
            &sql,
            vec![],
            "",
            "",
            0,
            0,
            None,
            FIELDS,
            |r: &Reader<'_>| Ok((r.boolean(0), r.int(1), r.int(2), r.text(3))),
        )
    })
}

// @implements COL-8
fn check(d: &PostgresDriver, t: &str) {
    let all = format!("{t} ORDER BY id");
    let first = format!("{t} WHERE id = 1");
    assert_eq!(
        read(d, "flag, bits, wide, bits AS text", &all).unwrap(),
        [
            (Ok(true), Ok(5), Ok(i64::MAX), Ok("101".to_string())),
            (Ok(false), Ok(0), Ok(0), Ok("000".to_string())),
            (
                Err(State::Null),
                Err(State::Null),
                Err(State::Null),
                Err(State::Null)
            ),
        ]
    );
    // The digits of a NUMERIC are those of a decimal.
    let total = read(d, "flag, total AS bits, wide, NULL::text AS text", &first).unwrap();
    assert_eq!(total[0].1, Ok(101));
    let failure = |columns: &str| format!("{:?}", read(d, columns, &first).unwrap_err());
    let loose = failure("flag, loose AS bits, wide, NULL::text AS text");
    assert!(loose.contains("a VARBIT is no number"), "{loose}");
    let ones = "1".repeat(64);
    let past = failure(&format!(
        "flag, bits, B'{ones}' AS wide, NULL::text AS text"
    ));
    assert!(past.contains("outside the int range"), "{past}");

    const LIST: &[Field] = &[field("list", "list", &[field("", "int", &[])])];
    let list = with_ambient_context(&for_driver(d), || {
        let sql = format!("SELECT list FROM {first}");
        query(&sql, vec![], "", "", 0, 0, None, LIST, |r: &Reader<'_>| {
            Ok(r.list(0).is_ok())
        })
    });
    let list = format!("{:?}", list.unwrap_err());
    assert!(list.contains("no list of numbers"), "{list}");
}

// @verifies COL-8
#[test]
fn postgres_bit_columns_are_read_as_the_values_they_hold() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let t = format!("scp_pgbit_rs_{}", std::process::id());
    let d = PostgresDriver::connect(&common::pg_conn_string()).expect("postgres connect");
    d.exec_ddl(&[
        format!("DROP TABLE IF EXISTS {t}"),
        format!("CREATE TABLE {t} (id INT PRIMARY KEY, flag BIT(1), bits BIT(3), wide BIT(64), loose VARBIT, list BIT(2)[], total NUMERIC)"),
        format!("INSERT INTO {t} VALUES (1, B'1', B'101', 9223372036854775807::bit(64), B'101', ARRAY[B'11'], 101), (2, B'0', B'000', 0::bit(64), B'', NULL, 0), (3, NULL, NULL, NULL, NULL, NULL, NULL)"),
    ])
    .expect("postgres table");
    check(&d, &t);
    with_middleware_scope(|| {
        let hook = SqlHookFn(|sql: &str, params: &[Value], next: &SqlNext| next(sql, params));
        use_middleware(&create_middleware(Some(hook), None::<fn()>));
        check(&d, &t);
    });
    d.exec_ddl(&[format!("DROP TABLE {t}")]).expect("drop");
}
