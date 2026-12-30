//! What a method hook reads and sets of a statement: the values it writes, and the rows it gave.

use std::sync::{Arc, Mutex};

use litedbmodel_runtime::internal::{execute_sql, write_sql, WireList, WireRow, WireValue};
use litedbmodel_runtime::{
    create_middleware, for_driver, register_method_hook, use_middleware, with_ambient_context,
    with_ambient_transaction, with_middleware_scope, BehaviorError, Dyn, MethodCall, MethodHook,
    MethodKind, MethodNext, Row, SqlFailure, SqlHookFn, SqlNext, SqliteDriver, Value,
};

const INSERT: &str = "INSERT INTO t (id, name) VALUES (?, ?)";
const INSERT_MANY: &str = "INSERT INTO t (id, name) SELECT json_extract(value, '$.id'), json_extract(value, '$.name') FROM json_each(?)";

/// A method hook from a closure.
struct Hook<F>(F);
impl<F> MethodHook<usize> for Hook<F>
where
    F: Fn(&MethodNext<usize>, &[Dyn], &MethodCall) -> Result<usize, SqlFailure> + Send + Sync,
{
    fn wrap(
        &self,
        _model: &Dyn,
        next: &MethodNext<usize>,
        args: &[Dyn],
    ) -> Result<usize, SqlFailure> {
        (self.0)(next, args, args[0].downcast_ref().expect("the call"))
    }
}

/// A hook that does `change` before `next`, or without it.
fn setting(change: fn(&MethodCall), passed: bool) -> impl MethodHook<usize> {
    Hook(
        move |next: &MethodNext<usize>, args: &[Dyn], call: &MethodCall| {
            change(call);
            if passed {
                next(args)
            } else {
                Ok(0)
            }
        },
    )
}

fn text(s: &str) -> WireValue {
    WireValue::Str(s.to_string().into())
}

fn str_value(s: &str) -> Value {
    Value::Str(s.to_string())
}

fn list(items: Vec<WireValue>) -> WireValue {
    WireValue::List(WireList { items })
}

fn row(entries: Vec<(&'static str, WireValue)>) -> WireRow {
    WireRow {
        entries: entries.into_iter().map(|(k, v)| (k.into(), v)).collect(),
    }
}

fn records(names: &[&str]) -> WireValue {
    let ids = 1..;
    list(
        ids.zip(names)
            .map(|(id, name)| {
                WireValue::Row(row(vec![("id", WireValue::int(id)), ("name", text(name))]))
            })
            .collect(),
    )
}

fn database(rows: &[&str]) -> SqliteDriver {
    let mut ddl = vec!["CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)".to_string()];
    ddl.extend(rows.iter().map(|r| format!("INSERT INTO t VALUES ({r})")));
    SqliteDriver::in_memory(&ddl).unwrap()
}

/// Run `body` on `db` with a hook of `kind`: what it returned, and the statements sent.
fn hooked<R>(
    db: &SqliteDriver,
    kind: MethodKind,
    hook: impl MethodHook<usize> + 'static,
    body: impl FnOnce() -> Result<R, BehaviorError>,
) -> (Result<R, BehaviorError>, Vec<String>) {
    let sent = Arc::new(Mutex::new(Vec::new()));
    let seen = sent.clone();
    let out = with_middleware_scope(|| {
        let observe = SqlHookFn(move |sql: &str, params: &[Value], next: &SqlNext| {
            seen.lock().unwrap().push(sql.to_string());
            next(sql, params)
        });
        use_middleware(&create_middleware::<(), _, fn()>(Some(observe), None));
        register_method_hook::<usize, _>(kind, hook);
        with_ambient_context(&for_driver(db), body)
    });
    let sent = sent.lock().unwrap().clone();
    (out, sent)
}

/// Run one write in a transaction with a hook of `kind`: its failure, the names in `t` after it, and the statements sent.
fn written(
    kind: MethodKind,
    hook: impl MethodHook<usize> + 'static,
    statement: &str,
    params: Vec<WireValue>,
    call: &str,
    opts: Option<WireRow>,
) -> (Option<String>, Vec<String>, Vec<String>) {
    let db = database(&[]);
    let mut failed = None;
    let (out, sent) = hooked(&db, kind, hook, || {
        let ctx = for_driver(&db);
        with_ambient_transaction(&ctx, || {
            let out = write_sql(statement, params, call, "", 0, 0, opts);
            failed = out.err().map(|e| e.message);
            Ok(()) // the transaction commits whatever it wrote
        })
    });
    out.unwrap();
    (failed, names(&db), sent)
}

fn names(db: &SqliteDriver) -> Vec<String> {
    let rows = with_middleware_scope(|| {
        with_ambient_context(&for_driver(db), || {
            execute_sql("SELECT name FROM t ORDER BY id", vec![], "", "", 0, 0, None)
        })
    });
    let name = |r: WireValue| match r {
        WireValue::Row(mut r) => match r.entries.remove(0).1 {
            WireValue::Str(s) => s.into_owned(),
            other => panic!("{other:?}"),
        },
        other => panic!("{other:?}"),
    };
    rows.unwrap().into_iter().map(name).collect()
}

/// A hook reads the values a create and a create_many write, and those it sets are the ones stored: one for every record, or
/// one for each.
// @verifies GEN-13
#[test]
fn a_method_hook_sets_the_values_a_write_stores() {
    let set: fn(&MethodCall) = |c| c.set("name", vec![str_value("x")]);
    let each: fn(&MethodCall) = |c| {
        let louder = |v| match v {
            Value::Str(s) => Value::Str(s + "!"),
            other => panic!("{other:?}"),
        };
        let values = c.values("name").expect("the statement writes it");
        c.set("name", values.into_iter().map(louder).collect());
    };
    let many = "T.createMany:id,name;id=@,name=@";
    for (kind, change, statement, params, call, want) in [
        (
            MethodKind::Create,
            set,
            INSERT,
            vec![WireValue::int(1), text("a")],
            "T.create:id,name;id=0,name=1",
            vec!["x"],
        ),
        (
            MethodKind::CreateMany,
            set,
            INSERT_MANY,
            vec![records(&["a", "b"])],
            many,
            vec!["x", "x"],
        ),
        (
            MethodKind::CreateMany,
            each,
            INSERT_MANY,
            vec![records(&["a", "b"])],
            many,
            vec!["a!", "b!"],
        ),
    ] {
        let (failed, stored, _) =
            written(kind, setting(change, true), statement, params, call, None);
        assert_eq!(
            (failed, stored),
            (None, want.iter().map(|s| s.to_string()).collect())
        );
    }
}

/// The call, the statement, the kind, the params, what the hook sets, and the failure.
type Refused = (
    &'static str,
    &'static str,
    MethodKind,
    Vec<WireValue>,
    fn(&MethodCall),
    &'static str,
);

/// What a hook cannot set fails the operation, and nothing is sent, also when the hook does not call `next`.
// @verifies GEN-13
#[test]
fn what_a_method_hook_cannot_set_fails_the_write() {
    let one = || vec![WireValue::int(1), text("a")];
    let cases: Vec<Refused> = vec![
        (
            "T.create:id,name,tenant_id;id=0,name=1",
            INSERT,
            MethodKind::Create,
            one(),
            |c| c.set("tenant_id", vec![Value::Int(7)]),
            "cannot set tenant_id: the statement has no value of the column",
        ),
        (
            "T.create:id,name;id!0,name=1",
            INSERT,
            MethodKind::Create,
            one(),
            |c| c.set("id", vec![Value::Int(7)]),
            "cannot set id: the value is a key",
        ),
        (
            "T.createMany:id,name;id=@,name=@",
            INSERT_MANY,
            MethodKind::CreateMany,
            vec![records(&["a", "b", "c"])],
            |c| c.set("name", vec![Value::Null, Value::Null]),
            "cannot set name: 2 values for 3 records",
        ),
        (
            "T.create:id,name;id=0,name=1",
            INSERT,
            MethodKind::Create,
            one(),
            |c| c.set_rows(vec![]),
            "gives back no rows",
        ),
    ];
    for (call, statement, kind, params, change, want) in cases {
        for passed in [true, false] {
            let hook = setting(change, passed);
            let (failed, stored, sent) = written(kind, hook, statement, params.clone(), call, None);
            let failed = failed.expect(want);
            assert!(failed.contains(want), "{failed}");
            assert!(stored.is_empty(), "{want}: {stored:?}");
            assert!(!sent.iter().any(|s| s.contains("INSERT")), "{sent:?}");
        }
    }
}

/// The places are counted through the parts of the statement, with what the call leaves out. A column it leaves out has no
/// value.
// @verifies GEN-13, GEN-13-1
#[test]
fn a_method_hook_sets_a_value_in_a_part_of_the_statement() {
    let item = |skipped: bool, sql: &'static str, params: Vec<WireValue>| {
        WireValue::Row(row(vec![
            ("skipped", WireValue::Bool(skipped)),
            ("sql", text(sql)),
            ("params", list(params)),
        ]))
    };
    let part = |tail: &str, items: Vec<WireValue>| {
        WireValue::Row(row(vec![
            ("lead", text("")),
            ("join", text(", ")),
            ("items", list(items)),
            ("tail", text(tail)),
            ("tailParams", list(vec![])),
            ("needed", WireValue::Bool(false)),
        ]))
    };
    let change: [fn(&MethodCall); 2] = [
        |c| {
            assert_eq!(c.values("id"), Some(vec![Value::Int(5)]));
            c.set("name", vec![str_value("x")]);
        },
        |c| {
            assert_eq!(c.values("id"), None);
            c.set("name", vec![str_value("x")]);
        },
    ];
    for skipped in [false, true] {
        let columns = vec![item(skipped, "id", vec![]), item(false, "name", vec![])];
        let values = vec![
            item(skipped, "?", vec![WireValue::int(5)]),
            item(false, "?", vec![text("a")]),
        ];
        let opts = row(vec![
            ("db", WireValue::Null),
            (
                "parts",
                list(vec![part(") VALUES (", columns), part(")", values)]),
            ),
            ("guard", WireValue::Null),
            ("cast", WireValue::Null),
        ]);
        let (failed, stored, _) = written(
            MethodKind::Create,
            setting(change[usize::from(skipped)], true),
            "INSERT INTO t (",
            vec![],
            "T.create:id,name;id=0,name=1",
            Some(opts),
        );
        assert_eq!((failed, stored), (None, vec!["x".to_string()]));
    }
}

/// A hook reads the rows of a find after `next`, and those it gives are what the caller gets; without `next` too. A count is a
/// row.
// @verifies GEN-13
#[test]
fn a_method_hook_replaces_the_rows_of_a_read() {
    let db = database(&["1, 'a'", "2, 'b'"]);
    let find = || {
        let sql = "SELECT id, name FROM t ORDER BY id";
        execute_sql(sql, vec![], "T.find", " WHERE ", 22, 0, None)
    };
    let named =
        |id: i64, name: String| Row::new([("id", Value::Int(id)), ("name", Value::Str(name))]);
    let mask = Hook(
        move |next: &MethodNext<usize>, args: &[Dyn], call: &MethodCall| {
            let n = next(args)?;
            let rows = call.rows().into_iter().map(|r| {
                let name: String = r.get("name")?;
                Ok(named(r.get("id")?, name + "*"))
            });
            call.set_rows(rows.collect::<Result<_, SqlFailure>>()?);
            Ok(n)
        },
    );
    let cells = |rows: Vec<(i64, &str)>| -> Vec<WireValue> {
        let cell = |(id, name)| {
            WireValue::Row(row(vec![("id", WireValue::int(id)), ("name", text(name))]))
        };
        rows.into_iter().map(cell).collect()
    };
    let (masked, _) = hooked(&db, MethodKind::Find, mask, find);
    assert_eq!(masked.unwrap(), cells(vec![(1, "a*"), (2, "b*")]));

    let kept = Hook(move |_: &MethodNext<usize>, _: &[Dyn], call: &MethodCall| {
        call.set_rows(vec![named(9, "kept".to_string())]);
        Ok(0)
    });
    let (rows, sent) = hooked(&db, MethodKind::Find, kept, find);
    assert_eq!(rows.unwrap(), cells(vec![(9, "kept")]));
    assert!(sent.is_empty(), "{sent:?}");

    let more = Hook(
        |next: &MethodNext<usize>, args: &[Dyn], call: &MethodCall| {
            let n = next(args)?;
            let count: i64 = call.rows()[0].get("count")?;
            call.set_rows(vec![Row::new([("count", Value::Int(count + 38))])]);
            Ok(n)
        },
    );
    let (rows, _) = hooked(&db, MethodKind::Count, more, || {
        let sql = "SELECT COUNT(*) as count FROM t";
        execute_sql(sql, vec![], "T.count", " WHERE ", 31, 0, None)
    });
    let count = WireValue::Row(row(vec![("count", WireValue::int(40))]));
    assert_eq!(rows.unwrap(), vec![count]);
}
