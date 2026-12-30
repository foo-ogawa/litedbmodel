//! LIVE-DB (PG:5433): a CHAR(n), an ENUM, a VARCHAR and a TEXT column as the keys of relations and of batches, and as the
//! values of batches (`conformance/text-keys.ts`).

#![cfg(feature = "livedb")]

use litedbmodel_runtime::internal::ExecDdl;
use litedbmodel_runtime::{
    for_driver, raw_execute, with_ambient_context, with_ambient_transaction, BehaviorError,
    PostgresDriver,
};

mod common;
#[path = "gen/text_keys.rs"]
#[rustfmt::skip]
mod text_keys;

use common::{pg_conn_string, require_live_db};
use text_keys::{Code, CodeKind, CodeName, Item, NewCode, NewDoc};

// @implements REL-1-1, SQL-2
const DROP: [&str; 7] = [
    "DROP TABLE IF EXISTS tk_docs",
    "DROP TABLE IF EXISTS tk_tagged",
    "DROP TABLE IF EXISTS tk_items",
    "DROP TABLE IF EXISTS tk_codes",
    "DROP TYPE IF EXISTS tk_kind",
    "DROP TABLE IF EXISTS tk_numbers",
    "DROP TYPE IF EXISTS tk_number",
];
// @implements REL-1-1, SQL-2
const SCHEMA: [&str; 11] = [
    "CREATE TABLE tk_docs (id BIGINT PRIMARY KEY, doc JSONB)",
    "CREATE TABLE tk_tagged (id INT, tags TEXT[])",
    "INSERT INTO tk_tagged VALUES (1, ARRAY['a', 'b'])",
    "CREATE TYPE tk_number AS ENUM ('7', '8')",
    "CREATE TABLE tk_numbers (id INT PRIMARY KEY, kind tk_number, code CHAR(6), name VARCHAR(40), note TEXT)",
    "INSERT INTO tk_numbers VALUES (1, '7', '7', '7', '7'), (2, '8', '7', '7', '7'), (3, '8', '8', '1e+21', '1.5e+21'), (4, '8', '8', '1e-7', '1.5e-7'), (5, '8', '8', '100000000000000000000', '0.000001'), (6, '8', '8', '0.1', '-0.1'), (7, '8', '8', '1', '0'), (8, '8', '8', '621984972275886.2', '9'), (9, '8', '8', '1.0', '0.0')",
    "CREATE TYPE tk_kind AS ENUM ('new', 'old')",
    "CREATE TABLE tk_codes (code CHAR(6) PRIMARY KEY, kind tk_kind, name VARCHAR(20), note TEXT)",
    "CREATE TABLE tk_items (id INT PRIMARY KEY, code CHAR(6), kind tk_kind, name VARCHAR(20), note TEXT)",
    "INSERT INTO tk_codes VALUES ('AB', 'new', 'a', 'x'), ('CD', 'old', 'b', 'y'), ('ABCDEF', 'new', 'c', 'z')",
    "INSERT INTO tk_items VALUES (1, 'AB', 'new', 'a', 'x'), (2, 'AB', 'old', 'a', 'x'), (3, 'CD', 'old', 'b', 'x'), \
     (4, 'ABCDEF', 'new', 'c', 'z'), (5, 'ABCDEF', 'new', 'c', 'z')",
];

// @implements REL-1-1, SQL-2
fn ok<T>(result: Result<T, BehaviorError>) -> T {
    result.unwrap_or_else(|e| panic!("{}", e.message))
}

// @implements REL-1-1, SQL-2
fn ids(items: &[Item]) -> Vec<i64> {
    items.iter().map(|i| i.id).collect()
}

// @implements REL-1-1, SQL-2
fn texts(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

// @implements REL-1-1, SQL-2
fn exec_ddl(driver: &PostgresDriver, statements: &[&str]) {
    driver.exec_ddl(&texts(statements)).expect("DDL");
}

// @verifies REL-1-1, SQL-2, RAW-2-02, GEN-12-4
#[test]
fn text_columns_are_keys_and_values() {
    require_live_db("LITEDBMODEL_LIVEDB");
    let driver = PostgresDriver::connect(&pg_conn_string()).expect("pg connect");
    exec_ddl(&driver, &DROP);
    exec_ddl(&driver, &SCHEMA);
    let ctx = for_driver(&driver);

    let codes = ok(with_ambient_context(&ctx, text_keys::load));
    let got: Vec<_> = ok(with_ambient_context(&ctx, || {
        let relations = |c: &Code| {
            Ok([
                ids(c.byCode()?),
                ids(c.byKind()?),
                ids(c.byBoth()?),
                ids(c.byText()?),
                ids(c.first()?),
                ids(c.firstOfBoth()?),
            ])
        };
        codes.iter().map(relations).collect::<Result<_, _>>()
    }));
    let got: Vec<_> = codes.iter().map(|c| c.code.trim_end()).zip(got).collect();
    let all = |r: [&[i64]; 6]| r.map(<[i64]>::to_vec);
    assert_eq!(
        got,
        [
            ("AB", all([&[1, 2], &[1, 4, 5], &[1], &[1, 2], &[1], &[1]])),
            (
                "ABCDEF",
                all([&[4, 5], &[1, 4, 5], &[4, 5], &[4, 5], &[4], &[4]])
            ),
            ("CD", all([&[3], &[2, 3], &[3], &[], &[3], &[3]])),
        ]
    );
    // An array column declared as a text fails where it is read.
    let Err(mismatch) = with_ambient_context(&ctx, text_keys::tagsAsText) else {
        panic!("an array was read as a text");
    };
    assert!(
        mismatch.message.contains("tags: expected string, got arr"),
        "{}",
        mismatch.message
    );
    let with_new = ok(with_ambient_context(&ctx, text_keys::loadNew));
    let new_items: Vec<Vec<_>> = ok(with_ambient_context(&ctx, || {
        let ids = |c: &Code| Ok(c.newItems()?.iter().map(|i| i.id).collect());
        with_new.iter().map(ids).collect()
    }));
    assert_eq!(new_items, [vec![Some(1)], vec![Some(4), Some(5)], vec![]]);

    let ab = codes[0].code.clone();
    let by_codes =
        |keys: Vec<String>| ok(with_ambient_context(&ctx, || text_keys::byCodes(keys))).len();
    assert_eq!(by_codes(vec![ab.clone(), "CD".to_string()]), 2);
    assert_eq!(by_codes(vec![]), 0);
    let by_kinds = |keys: Vec<String>| ok(with_ambient_context(&ctx, || text_keys::byKinds(keys)));
    assert_eq!(by_kinds(texts(&["new"])).len(), 2);
    assert_eq!(by_kinds(vec![]).len(), 0);

    let code = |[code, kind, name, note]: [&str; 4]| NewCode {
        code: code.to_string(),
        kind: kind.to_string(),
        name: name.to_string(),
        note: note.to_string(),
    };
    let name = |code: &str, kind: &str, name: &str| CodeName {
        code: code.to_string(),
        kind: kind.to_string(),
        name: name.to_string(),
    };
    let kind = |code: &str, kind: &str| CodeKind {
        code: code.to_string(),
        kind: kind.to_string(),
    };
    ok(with_ambient_transaction(&ctx, || {
        text_keys::add(vec![
            code(["EF", "old", "d", "w"]),
            code(["GH", "new", "e", ""]),
        ])?;
        text_keys::rename(vec![name(&ab, "new", "A"), name("CD", "new", "not this")])?;
        text_keys::setKinds(vec![kind(&ab, "old"), kind("EF", "new")])?;
        text_keys::add(vec![])?;
        text_keys::rename(vec![])?;
        text_keys::setKinds(vec![])
    }));
    let rows = by_kinds(texts(&["new", "old"]));
    let got: Vec<_> = rows
        .iter()
        .map(|r| {
            [&r.kind, &r.name, &r.note]
                .iter()
                .fold(r.code.trim_end().to_string(), |line, v| {
                    format!("{line} {}", v.as_deref().unwrap_or("NULL"))
                })
        })
        .collect();
    assert_eq!(
        got,
        [
            "AB old A x",
            "ABCDEF new c z",
            "CD old b y",
            "EF new d w",
            "GH new e "
        ]
    );

    // A string argument of a JSON column is written as the text of its document, by a create and by a batch.
    ok(with_ambient_transaction(&ctx, || {
        let docs = vec![NewDoc {
            doc: r#"{"a":2}"#.to_string(),
            id: 2,
        }];
        text_keys::addDocs(1, r#"{"a":1}"#.to_string(), docs)
    }));
    let docs = with_ambient_context(&ctx, || {
        raw_execute(&ctx, "SELECT string_agg(jsonb_typeof(doc) || ':' || (doc->>'a'), ' ' ORDER BY id) AS d FROM tk_docs", &[], false)
    })
    .expect("the documents");
    assert_eq!(
        docs.rows[0].get::<String>("d").expect("a text"),
        "object:1 object:2"
    );

    // A statement with numbered placeholders takes its values by number.
    let numbered = |name: &str, note: &str| {
        let (name, note) = (name.to_string(), note.to_string());
        ok(with_ambient_context(&ctx, || {
            text_keys::numbered(name, note)
        }))
        .len()
    };
    ok(with_ambient_context(&ctx, || {
        text_keys::renumber("c".to_string(), "n".to_string())
    }));
    assert_eq!(numbered("A", "x"), 1);
    assert_eq!(numbered("x", "A"), 0);
    assert_eq!(numbered("c", "n"), 1);
    assert_eq!(numbered("b", "y"), 1);

    // A number compared with a text is sent as the text JavaScript has of it.
    let numbers = |find: &dyn Fn() -> Result<Vec<text_keys::Number>, BehaviorError>| {
        let rows = ok(with_ambient_context(&ctx, find));
        rows.iter().map(|r| r.id).collect::<Vec<_>>()
    };
    assert_eq!(numbers(&|| text_keys::numbersOf(7)), [1]);
    let fractions = [
        (1e21, 1.5e21),
        (1e-7, 1.5e-7),
        (1e20, 1e-6),
        (0.1, -0.1),
        (1.0, 0.0),
        (621_984_972_275_886.3, 9.0),
    ];
    for (id, (name, note)) in (3..).zip(fractions) {
        assert_eq!(numbers(&|| text_keys::fractionsOf(name, note)), [id]);
    }
    let names = fractions.map(|(name, _)| name).to_vec();
    assert_eq!(
        numbers(&|| text_keys::fractionsIn(names.clone())),
        [3, 4, 5, 6, 7, 8]
    );
    exec_ddl(&driver, &DROP);
}
