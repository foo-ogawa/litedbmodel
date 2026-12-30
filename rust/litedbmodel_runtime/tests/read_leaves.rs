//! The leaves of a read and its relations (`query`, `distinct`, `tuples`) and the `Reader` of its
//! rows, on in-memory SQLite.

use litedbmodel_runtime::generated::{
    _CapGuard, _CastColumns, _ExecOptions, _Pair, _PartItem, _StatementPart, batches, concat,
    distinct, first as first_of, json_text, one, query, run_sql, tuples, BehaviorError, Field,
    Param, Reader, State,
};
use litedbmodel_runtime::{
    create_middleware, for_driver, use_middleware, with_ambient_context, with_middleware_scope,
    LimitExceededError, Row as Record, SeamResult, SqlHookFn, SqlNext, SqliteDriver, Value,
    LIMIT_CONTEXT_FIND, LIMIT_CONTEXT_RELATION,
};

const FIELDS: &[Field] = &[field("id", false), field("title", true)];

const fn field(name: &'static str, nullable: bool) -> Field {
    Field {
        name,
        kind: "string",
        nullable,
        optional: false,
        children: &[],
    }
}

fn on_sqlite<R>(f: impl FnOnce() -> R) -> R {
    let driver = SqliteDriver::in_memory(&[]).unwrap();
    with_ambient_context(&for_driver(&driver), f)
}

/// What a `Reader` says of the first column of `sql`.
fn first<T: 'static>(
    sql: &str,
    opts: Option<_ExecOptions>,
    read: fn(&Reader<'_>) -> Result<T, BehaviorError>,
) -> T {
    let rows = on_sqlite(|| query(sql, vec![], "", "", 0, 0, opts, &FIELDS[..1], read));
    rows.unwrap().remove(0)
}

#[test]
fn an_integer_is_read_without_losing_anything() {
    let int = |v: &str| first(&format!("SELECT {v} AS id"), None, |r| Ok(r.int(0)));
    for (v, want) in [
        ("7", Ok(7)),
        ("1.0", Ok(1)),
        ("-9223372036854775808.0", Ok(i64::MIN)),
        ("NULL", Err(State::Null)),
        ("1.5", Err(State::WrongType)),
        ("9223372036854775808.0", Err(State::WrongType)),
        ("-18446744073709551616.0", Err(State::WrongType)),
        ("9e999", Err(State::WrongType)),
        ("-9e999", Err(State::WrongType)),
        ("'7'", Ok(7)),
        ("'-12'", Ok(-12)),
        ("'+7'", Err(State::WrongType)),
        ("'x'", Err(State::WrongType)),
        ("'1.0'", Err(State::WrongType)),
        ("'9223372036854775808'", Err(State::WrongType)),
    ] {
        assert_eq!(int(v), want, "{v}");
    }
}

#[test]
fn a_number_is_the_value_of_the_database() {
    let float = |v: &str| first(&format!("SELECT {v} AS id"), None, |r| Ok(r.float(0)));
    for (v, want) in [
        ("1.5", Ok(1.5)),
        ("3", Ok(3.0)),
        ("9e999", Ok(f64::INFINITY)),
        ("-9e999", Ok(f64::NEG_INFINITY)),
        ("'1.5'", Err(State::WrongType)),
    ] {
        assert_eq!(float(v), want, "{v}");
    }
}

// @verifies COL-8, FR-011-01
#[test]
fn a_list_of_sqlite_is_the_text_of_a_json_list() {
    let list = |text: &str| {
        first(&format!("SELECT '{text}' AS id"), None, |r| {
            Ok(r.list(0).map(|items| {
                let element =
                    |item: Reader<'_>| match (item.text(0), item.float(0), item.boolean(0)) {
                        (Ok(s), ..) => s,
                        (_, Ok(f), _) => f.to_string(),
                        (.., Ok(b)) => b.to_string(),
                        (state, ..) => format!("{state:?}"),
                    };
                items.into_iter().map(element).collect::<Vec<_>>()
            }))
        })
    };
    let texts = |of: &[&str]| Ok(of.iter().map(|s| s.to_string()).collect::<Vec<_>>());
    assert_eq!(
        list(r#"["水", "a\"b\\,", "\n\t\u0041\ud83c\udf31"]"#),
        texts(&["水", "a\"b\\,", "\n\tA🌱"])
    );
    assert_eq!(list("[-0.25, 3]"), texts(&["-0.25", "3"]));
    assert_eq!(list("[true, false]"), texts(&["true", "false"]));
    assert_eq!(list("[]"), texts(&[]));
    for text in [
        "null",
        "5",
        r#"{"a": 1}"#,
        "[1",
        "[1] 2",
        "abc",
        "[1,]",
        "[,1]",
        "[1 2]",
        "[inf]",
        r#"["a]"#,
        r#"["\ud83c"]"#,
    ] {
        assert_eq!(list(text), Err(State::WrongType), "{text}");
    }
    let integer = |r: &Reader<'_>| Ok(r.list(0).unwrap()[0].int(0));
    let largest = first("SELECT '[9223372036854775807]' AS id", None, integer);
    assert_eq!(largest, Ok(i64::MAX));
}

#[test]
fn a_column_is_read_as_it_is_declared() {
    let cast = |bool: Option<&str>, text: Option<&str>| {
        let names = |n: Option<&str>| n.map(|n| vec![n.to_string()]);
        Some(_ExecOptions {
            cast: Some(_CastColumns {
                bool: names(bool),
                text: names(text),
                ..Default::default()
            }),
            ..Default::default()
        })
    };
    let bools = |v: &str, opts| first(&format!("SELECT {v} AS id"), opts, |r| Ok(r.boolean(0)));
    assert_eq!(bools("1", cast(Some("id"), None)), Ok(true));
    assert_eq!(bools("0", cast(Some("id"), None)), Ok(false));
    assert_eq!(bools("2", cast(Some("id"), None)), Err(State::WrongType));
    assert_eq!(bools("1", None), Err(State::WrongType));
    let text = |v: &str, opts| first(&format!("SELECT {v} AS id"), opts, |r| Ok(r.text(0)));
    assert_eq!(text("12", cast(None, Some("id"))), Ok("12".into()));
    assert_eq!(text("0.5", cast(None, Some("id"))), Ok("0.5".into()));
    assert_eq!(text("12", None), Err(State::WrongType));
    for (v, want) in [
        ("NULL", "null null"),
        ("1.5", "number 1.5"),
        ("'x'", "string x"),
    ] {
        let (kind, raw) = first(&format!("SELECT {v} AS id"), None, |r| Ok(r.describe(0)));
        assert_eq!(format!("{kind} {raw}"), want);
    }
}

type Post = (i64, Result<String, State>);

fn post(r: &Reader<'_>) -> Result<Post, BehaviorError> {
    match r.int(0) {
        Ok(id) => Ok((id, r.text(1))),
        Err(_) => Err(BehaviorError::new("NOT_AN_ID", "not an id")),
    }
}

fn posts(
    sql: &str,
    params: Vec<Param>,
    opts: Option<_ExecOptions>,
) -> Result<Vec<Post>, BehaviorError> {
    on_sqlite(|| query(sql, params, "", "", 0, 0, opts, FIELDS, post))
}

fn of(id: i64, title: &str) -> Post {
    (id, Ok(title.to_string()))
}

#[test]
fn the_columns_are_found_by_name() {
    let read = |sql: &str| posts(sql, vec![], None).unwrap();
    let sql = "SELECT 'a' AS title, 7 AS id, 'x' AS other UNION ALL SELECT NULL, 8, 'y'";
    assert_eq!(read(sql), [of(7, "a"), (8, Err(State::Null))]);
    assert_eq!(read("SELECT 7 AS id"), [(7, Err(State::Missing))]);
    assert_eq!(read("SELECT 7 AS id, 'a' AS title, 8 AS id"), [of(8, "a")]);
    assert_eq!(read("SELECT 7 AS id WHERE 1 = 0"), []);
}

#[test]
fn the_cap_comes_before_the_rows() {
    let sql = "SELECT 'x' AS id UNION ALL SELECT 'y'";
    let capped = _ExecOptions {
        guard: Some(_CapGuard {
            limit: 1,
            ..Default::default()
        }),
        ..Default::default()
    };
    let code = |opts| posts(sql, vec![], opts).unwrap_err().code;
    assert_eq!(code(Some(capped)), "LIMIT_EXCEEDED");
    assert_eq!(code(None), "NOT_AN_ID");
}

// @verifies LIMIT-1, GEN-10, FR-031-01
#[test]
fn a_sqlite_read_over_the_cap_has_the_limit_error_as_its_source() {
    let sql = "SELECT 1 AS id UNION ALL SELECT 2";
    let failure = |relation: &str| {
        let capped = _ExecOptions {
            guard: Some(_CapGuard {
                limit: 1,
                model: Some("posts".into()),
                relation: relation.into(),
            }),
            ..Default::default()
        };
        posts(sql, vec![], Some(capped)).unwrap_err()
    };
    for (name, context, relation, read) in [
        (
            "",
            LIMIT_CONTEXT_FIND,
            None,
            "find() on posts returned more than 1",
        ),
        (
            "comments",
            LIMIT_CONTEXT_RELATION,
            Some("comments"),
            "relation 'comments' on posts returned 2",
        ),
    ] {
        let failure = failure(name);
        let limit = std::error::Error::source(&failure)
            .and_then(|source| source.downcast_ref::<LimitExceededError>())
            .expect("the limit error");
        assert_eq!(
            (limit.limit, limit.count, limit.context.as_str()),
            (1, 2, context)
        );
        assert_eq!(
            (limit.model.as_deref(), limit.relation.as_deref()),
            (Some("posts"), relation)
        );
        let message = format!(
            "Query limit exceeded: {read} records, but limit is 1. This usually indicates a missing WHERE clause \
             or an N+1 query pattern. Set a higher limit or use pagination."
        );
        assert_eq!(limit.to_string(), message);
        assert_eq!(failure.message, message);
    }
}

#[test]
fn a_statement_binds_what_the_generated_code_gives() {
    let item = |skipped, sql: &str, param: Param| _PartItem {
        skipped,
        sql: sql.into(),
        params: vec![param],
    };
    let parts = vec![_StatementPart {
        lead: " WHERE ".into(),
        join: " AND ".into(),
        items: vec![
            item(true, "id = ?", 9.into()),
            item(false, "title = ?", "a".to_string().into()),
        ],
        tail: " LIMIT ?".into(),
        tailParams: vec![5.into()],
        needed: false,
    }];
    let opts = _ExecOptions {
        parts: Some(parts),
        ..Default::default()
    };
    let sql = "SELECT id, title FROM (SELECT ? AS id, 'a' AS title UNION ALL SELECT 2, 'b')";
    assert_eq!(
        posts(sql, vec![1.into()], Some(opts)).unwrap(),
        [of(1, "a")]
    );
    let record: Param = vec![("id", Param::from(1)), ("name", None::<String>.into())].into();
    for (param, want) in [
        (Param::from(vec![1, -2]), "[1,-2]"),
        (vec![Some("a".to_string()), None].into(), r#"["a",null]"#),
        (vec![record].into(), r#"[{"id":1,"name":null}]"#),
    ] {
        let got = posts("SELECT 1 AS id, ? AS title", vec![param], None);
        assert_eq!(got.unwrap(), [of(1, want)]);
    }
}

#[test]
fn a_middleware_sees_the_rows_and_its_change_is_read() {
    let got = with_middleware_scope(|| {
        let changes = |sql: &str, params: &[Value], next: &SqlNext| {
            let SeamResult::Rows(mut rows) = next(sql, params)? else {
                panic!("a read")
            };
            rows[0] = Record::new([
                ("title", Value::Str("changed".into())),
                ("id", Value::Int(7)),
            ]);
            rows[1] = Record::new([("id", Value::Int(8))]);
            Ok(SeamResult::Rows(rows))
        };
        use_middleware(&create_middleware(Some(SqlHookFn(changes)), None::<fn()>));
        posts(
            "SELECT 7 AS id, 'a' AS title UNION ALL SELECT 8, 'b'",
            vec![],
            None,
        )
    });
    assert_eq!(got.unwrap(), [of(7, "changed"), (8, Err(State::Missing))]);
}

fn pair<A, B>(a: A, b: B) -> _Pair<A, B> {
    _Pair { a, b }
}

#[test]
fn distinct_leaves_out_none_and_what_is_there() {
    let keys = vec![Some(2), None, Some(1), Some(2)];
    assert_eq!(distinct(&keys[..]).unwrap(), [2, 1]);
    assert_eq!(distinct(keys).unwrap(), [2, 1]);
    let s = |t: &str| Some(t.to_string());
    let texts = vec![s("b"), s("1"), s("01"), s("-"), s("b"), s("1")];
    assert_eq!(distinct(texts).unwrap(), ["b", "1", "01", "-"]);
    let three = |a: i64, b: &str, c: &str| Some(pair(a, pair(b.to_string(), c.to_string())));
    let keys = vec![
        three(1, "a", "b c"),
        None,
        three(1, "a b", "c"),
        three(1, "a", "b c"),
    ];
    assert_eq!(distinct(keys).unwrap().len(), 2);
}

#[test]
fn tuples_are_written_as_the_statement_takes_them() {
    let ints = vec![pair(1, 2), pair(9_007_199_254_740_993, -4)];
    assert_eq!(tuples(ints).unwrap(), "[[1,2],[9007199254740993,-4]]");
    let texts = vec![pair("a\"/b".to_string(), "é".to_string())];
    assert_eq!(tuples(texts).unwrap(), r#"[["a\"/b","é"]]"#);
    let others = vec![pair(true, 1.5), pair(false, 2.0)];
    assert_eq!(tuples(others).unwrap(), "[[true,1.5],[false,2]]");
    let three = vec![pair(1, pair("x".to_string(), 3))];
    assert_eq!(tuples(three).unwrap(), r#"[[1,"x",3]]"#);
    assert_eq!(tuples(Vec::<_Pair<i64, i64>>::new()).unwrap(), "[]");
}

// @verifies RAW-2, RAW-2-2, FR-008-05, FR-008-06
#[test]
fn run_sql_writes_outside_a_transaction_and_returns_the_number_of_rows_sqlite() {
    on_sqlite(|| {
        run_sql("CREATE TABLE users (id INTEGER, age INTEGER)", vec![], None).unwrap();
        run_sql(
            "INSERT INTO users VALUES (1, 1), (2, 2), (3, 3)",
            vec![],
            None,
        )
        .unwrap();
        let more = run_sql("UPDATE users SET age = age + ?", vec![10.into()], None);
        assert_eq!(more.unwrap(), 3);
        assert_eq!(run_sql("SELECT id FROM users", vec![], None).unwrap(), 3);
    });
}

// @verifies GEN-17, GEN-4
#[test]
fn first_one_and_concat() {
    assert_eq!(first_of(Vec::<i64>::new()).unwrap(), None);
    assert_eq!(first_of(vec![1, 2]).unwrap(), Some(1));
    assert_eq!(first_of(&[1, 2][..]).unwrap(), Some(1));
    assert_eq!(one(vec![1]).unwrap(), 1);
    assert_eq!(one(Vec::<i64>::new()).unwrap_err().code, "NO_ROW");
    assert_eq!(concat(Vec::<Vec<i64>>::new()).unwrap(), []);
    assert_eq!(concat(vec![vec![1], vec![], vec![2]]).unwrap(), [1, 2]);
}

// @verifies CRUD-8
#[test]
fn batches_cut_runs_then_split_each_in_first_seen_order() {
    let split = |size| {
        let runs = batches(vec!["a", "b", "c", "d"], vec![0, 1, 0, 0], size).unwrap();
        (runs.into_iter().map(|p| (p.a, p.b))).collect::<Vec<_>>()
    };
    let cut = [("a", vec!["a"]), ("b", vec!["b"]), ("c", vec!["c", "d"])];
    assert_eq!(split(2), cut);
    assert_eq!(split(0), [("a", vec!["a", "c", "d"]), ("b", vec!["b"])]);
    // A negative number splits with its neighbours only.
    let apart = batches(vec!["a", "b", "c", "d"], vec![-1, -2, -1, -1], 0).unwrap();
    assert_eq!(
        apart.into_iter().map(|p| p.b).collect::<Vec<_>>(),
        [vec!["a"], vec!["b"], vec!["c", "d"]]
    );
    assert!(batches(Vec::<i64>::new(), vec![], 2).unwrap().is_empty());
}

// @verifies GEN-12-3, GEN-12-4
#[test]
fn json_text_leaves_out_the_fields_named_where_they_are_null() {
    let none = || Param::from(None::<String>);
    let text = |t: &str| Param::from(t.to_string());
    let card = || {
        let place = Param::from(vec![("city", text("x")), ("zip", none())]);
        Param::from(vec![
            ("title", text("a")),
            ("phone", none()),
            ("note", none()),
            ("place", place),
            ("on", true.into()),
        ])
    };
    let empty = || Param::from(vec![("place", none())]);
    let one_card = r#"{"title":"a","note":null,"place":{"city":"x"},"on":true}"#;
    let both = r#"[{"title":"a","place":{"city":"x"},"on":true},{}]"#;
    for (value, omit, want) in [
        (card(), "phone,place,place.zip", one_card),
        (
            vec![card(), empty()].into(),
            "place,place.zip,phone,note",
            both,
        ),
        (empty(), "", r#"{"place":null}"#),
        (empty(), "place.zip", r#"{"place":null}"#),
    ] {
        assert_eq!(json_text(value, omit).unwrap(), want);
    }
}
