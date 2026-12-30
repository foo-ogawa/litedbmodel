//! What the hooks of a middleware do, written once for the five languages (`conformance/vectors-livedb/hooks.json`): here on
//! the modules generated for Rust. SQLite, PostgreSQL and MySQL, as the corpus.

use litedbmodel_runtime::{
    clear_middlewares, register_method_hook, remove_method_hook, remove_middleware,
    with_middleware_scope, DBModel, Dyn, MethodCall, MethodHook, MethodKind, MethodNext, Row,
    SeamResult,
};

use super::*;

fn read(file: &str) -> J {
    let root = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../conformance/vectors-livedb/"
    );
    serde_json::from_str(&std::fs::read_to_string(format!("{root}{file}")).unwrap()).unwrap()
}

fn text(v: &J, key: &str) -> Option<String> {
    v.get(key).and_then(J::as_str).map(str::to_string)
}

fn value(v: &J) -> Value {
    if v.is_null() {
        return Value::Null;
    }
    v.as_i64()
        .map(Value::Int)
        .unwrap_or_else(|| Value::Str(v.as_str().unwrap().to_string()))
}

/// What the hook lets through: `next` runs, unless the hook fails or does not go on.
fn passed<R>(
    hook: &J,
    next: impl FnOnce() -> Result<R, SqlFailure>,
    none: R,
) -> Result<R, SqlFailure> {
    if let Some(why) = text(hook, "fail") {
        return Err(SqlFailure {
            kind: "middleware_error".into(),
            policy: "fail".into(),
            sqlite_code: None,
            message: why,
            wrapped: None,
        });
    }
    if hook.get("stop").is_some() {
        return Ok(none);
    }
    next()
}

/// The hook of a scenario on a kind of method.
struct OnMethod(J);
impl MethodHook<usize> for OnMethod {
    fn wrap(
        &self,
        model: &Dyn,
        next: &MethodNext<usize>,
        args: &[Dyn],
    ) -> Result<usize, SqlFailure> {
        let hook = &self.0;
        let call: &MethodCall = args[0].downcast_ref().expect("the call");
        if text(hook, "model").is_some_and(|m| model.downcast_ref::<String>() != Some(&m)) {
            return next(args);
        }
        if let Some(cond) = hook.get("where") {
            call.where_(
                cond[0].as_str().unwrap(),
                cond.as_array().unwrap()[1..].iter().map(value).collect(),
            );
        }
        if let Some(was) = hook.get("was").and_then(J::as_array) {
            let values: Vec<Value> = was[1..].iter().map(value).collect();
            assert_eq!(call.values(was[0].as_str().unwrap()), Some(values));
        }
        if let Some(set) = hook.get("set") {
            call.set(set[0].as_str().unwrap(), vec![value(&set[1])]);
        }
        let n = passed(hook, || next(args), 0)?;
        if hook.get("first").is_some() {
            call.set_rows(call.rows().into_iter().skip(1).collect());
        }
        Ok(n)
    }
}

/// The hook of a scenario on the statements that read.
struct OnQuery(J);
impl MethodHook<Vec<Row>> for OnQuery {
    fn wrap(
        &self,
        _model: &Dyn,
        next: &MethodNext<Vec<Row>>,
        args: &[Dyn],
    ) -> Result<Vec<Row>, SqlFailure> {
        let [from, to] = [0, 1].map(|i| self.0["text"][i].as_str().unwrap());
        let sql: &String = args[0].downcast_ref().expect("the statement");
        let params: &Vec<Value> = args[1].downcast_ref().expect("its values");
        next(&[Dyn::new(sql.replace(from, to)), Dyn::new(params.clone())])
    }
}

/// Registers the middleware of a hook; what it gives takes it off.
fn register(hook: &J) -> Box<dyn FnOnce() -> bool> {
    let hook = hook.clone();
    let kind = match hook["on"].as_str().unwrap() {
        "execute" => {
            let on = SqlHookFn(move |sql: &str, params: &[Value], next: &SqlNext| {
                if !sql.starts_with(hook["at"].as_str().unwrap()) {
                    return next(sql, params);
                }
                match passed(&hook, || next(sql, params), SeamResult::Rows(vec![]))? {
                    SeamResult::Rows(rows) if hook.get("first").is_some() => {
                        Ok(SeamResult::Rows(rows.into_iter().skip(1).collect()))
                    }
                    other => Ok(other),
                }
            });
            let handle = create_middleware::<(), _, fn()>(Some(on), None);
            use_middleware(&handle);
            return Box::new(move || remove_middleware(&handle));
        }
        "query" => {
            let token = register_method_hook::<Vec<Row>, _>(MethodKind::Query, OnQuery(hook));
            return Box::new(move || remove_method_hook(token));
        }
        "find" => MethodKind::Find,
        "findOne" => MethodKind::FindOne,
        "count" => MethodKind::Count,
        "create" => MethodKind::Create,
        "createMany" => MethodKind::CreateMany,
        "update" => MethodKind::Update,
        "updateMany" => MethodKind::UpdateMany,
        "delete" => MethodKind::Delete,
        other => panic!("{other}"),
    };
    let token = register_method_hook::<usize, _>(kind, OnMethod(hook));
    Box::new(move || remove_method_hook(token))
}

/// Registers the middlewares of a scenario in the process, and takes off those it says.
fn register_all(scenario: &J) {
    if scenario.get("elsewhere").is_some() {
        with_middleware_scope(|| drop(register(&scenario["hook"])));
        return;
    }
    let off = register(&scenario["hook"]);
    if let Some(second) = scenario.get("second") {
        drop(register(second));
    }
    match text(scenario, "off").as_deref() {
        Some("first") => assert!(off()),
        Some("all") => clear_middlewares(),
        _ => (),
    }
}

/// The id of each row, with those of the rows of its relations.
fn ids(v: &J, relations: &J) -> J {
    if let Some(rows) = v.as_array() {
        return rows.iter().map(|row| ids(row, relations)).collect();
    }
    let below = relations.as_object().filter(|r| !r.is_empty());
    let own = v["id"].clone();
    match below {
        None => own,
        Some(below) => std::iter::once(own)
            .chain(below.iter().map(|(name, more)| ids(&v[name], more)))
            .collect(),
    }
}

/// The relations to read, as `with` takes them: those of each row `ids` has.
fn wanted(ids: &J, relations: &J) -> J {
    let (Some(ids), Some(below)) = (ids.as_array(), relations.as_object()) else {
        return J::Null;
    };
    if ids.first().is_some_and(|first| !first.is_array()) {
        let each = below.iter().zip(&ids[1..]);
        return each
            .map(|((name, more), ids)| (name.clone(), wanted(ids, more)))
            .collect::<Map<String, J>>()
            .into();
    }
    ids.iter().map(|row| wanted(row, relations)).collect()
}

struct Database {
    dialect: &'static str,
    driver: Box<dyn Driver>,
    schema: Vec<String>,
}

fn database(dialect: &'static str) -> Database {
    Database {
        dialect,
        driver: match dialect {
            "sqlite" => Box::new(SqliteDriver::in_memory(&[]).unwrap()),
            "postgres" => Box::new(PostgresDriver::connect(&pg_conn()).unwrap()),
            _ => Box::new(MysqlDriver::connect(&mysql_url()).unwrap()),
        },
        schema: {
            let corpus = read("livedb.json");
            let parts = [&corpus["schema"], &corpus["ownSchema"][dialect]];
            let list = |part: &J| serde_json::from_value::<Vec<String>>(part.clone()).unwrap();
            parts.into_iter().flat_map(list).collect()
        },
    }
}

/// The statements that reached the database, with their values.
type Sent = Vec<(String, Vec<Value>)>;

/// Seed, then run `body` in a request: what it gives, and the statements that reached the database.
fn run_with<R>(
    db: &Database,
    in_transaction: bool,
    body: impl FnMut() -> Result<R, BehaviorError>,
) -> (Result<R, BehaviorError>, Sent) {
    for statement in &db.schema {
        db.driver.prepare(statement).run(&[]).unwrap();
    }
    let log = Log::default();
    let out = with_middleware_scope(|| {
        record(&log);
        let ctx = for_driver(db.driver.as_ref());
        let mut body = body;
        with_ambient_context(&ctx, || {
            if in_transaction {
                with_ambient_transaction(&ctx, body)
            } else {
                body()
            }
        })
    });
    let sent = std::mem::take(&mut *log.lock().unwrap());
    (out, sent)
}

fn the_hooks_of_the_corpus(dialect: &'static str) {
    let _tables = TABLES.lock();
    let db = database(dialect);
    let none = J::Object(Map::new());
    let mut wrong = Vec::new();
    for s in read("hooks.json")["scenarios"].as_array().unwrap() {
        clear_middlewares();
        register_all(s);
        let mut check = |what: &str, got: &J, want: &J| {
            if canon(got) != canon(want) {
                let (got, want) = (canon(got), canon(want));
                wrong.push(format!(
                    "{}: {}: {what} {got} != {want}",
                    db.dialect, s["name"]
                ));
            }
        };
        let table = text(s, "table");
        let entry = text(s, "entry").unwrap();
        let (out, sent) = run_with(&db, table.is_some(), || {
            let want = wanted(&s["ids"], s.get("relations").unwrap_or(&none));
            call_entry(db.dialect, &entry, &s["input"], &want)
        });
        match (out, text(s, "fails")) {
            (Err(e), Some(why)) => {
                check("fails", &J::Bool(e.message.contains(&why)), &J::Bool(true))
            }
            (Err(e), None) => check("fails", &J::String(e.message), &J::Null),
            (Ok(_), Some(why)) => check("fails", &J::Null, &J::String(why)),
            (Ok(got), None) => {
                if let Some(count) = s.get("count") {
                    check("count", &got, count);
                }
                if let Some(want) = s.get("ids") {
                    check("ids", &ids(&got, s.get("relations").unwrap_or(&none)), want);
                }
            }
        }
        let words = sent
            .iter()
            .map(|(sql, _)| sql.split(' ').next().unwrap().replace("WITH", "SELECT"))
            .filter(|word| !["BEGIN", "COMMIT", "ROLLBACK"].contains(&word.as_str()))
            .map(J::String);
        check("sent", &words.collect(), &s["sent"]);
        if let Some(table) = table {
            let columns = text(s, "columns").unwrap();
            let rows = db
                .driver
                .prepare(&format!("SELECT {columns} FROM {table} ORDER BY id"))
                .all(&[])
                .unwrap();
            let cells = |row: J| -> J { row.as_object().unwrap().values().cloned().collect() };
            check(
                "rows",
                &rows.iter().map(|r| cells(wire_to_j(r))).collect(),
                &s["rows"],
            );
        }
    }
    clear_middlewares();
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

fn each_statement_of_a_transaction(dialect: &'static str) {
    let _tables = TABLES.lock();
    clear_middlewares();
    let db = database(dialect);
    let (hooks, corpus) = (read("hooks.json"), read("livedb.json"));
    let statements = &hooks["statements"];
    let raw = {
        let raw = statements["raw"][0].as_str().unwrap();
        // A statement written by hand is in the words of the driver.
        raw.replace('?', if db.dialect == "postgres" { "$1" } else { "?" })
    };
    let param = value(&statements["raw"][1]);
    let named = |name: &J| {
        let name = format!("{} [{}]", name.as_str().unwrap(), db.dialect);
        let all = corpus["vectors"].as_array().unwrap();
        all.iter().find(|v| v["name"] == name.as_str()).unwrap()
    };
    let vectors: Vec<&J> = statements["calls"]
        .as_array()
        .unwrap()
        .iter()
        .map(named)
        .collect();
    let (out, sent) = run_with(&db, true, || {
        for v in &vectors {
            call_entry(
                db.dialect,
                v["entry"].as_str().unwrap(),
                &v["input"],
                &J::Null,
            )?;
        }
        DBModel::query(&raw, std::slice::from_ref(&param)).map(drop)
    });
    out.unwrap();
    let mut want = vec![stmt_j("BEGIN", vec![])];
    for s in vectors
        .iter()
        .flat_map(|v| v["expectedStatements"].as_array().unwrap())
    {
        want.push(stmt_j(
            s["sql"].as_str().unwrap(),
            s["params"].as_array().unwrap().clone(),
        ));
    }
    want.push(stmt_j(&raw, vec![param_to_j(&param)]));
    want.push(stmt_j("COMMIT", vec![]));
    let got = sent
        .iter()
        .map(|(sql, params)| stmt_j(sql, params.iter().map(param_to_j).collect()));
    assert_eq!(
        canon(&got.collect()),
        canon(&J::Array(want)),
        "{}",
        db.dialect
    );
}

// @verifies GEN-13, MW-2, FR-034-01, FR-034-03, FR-034-04, FR-034-05, FR-034-06, FR-034-07, FR-034-08
#[test]
fn the_hooks_of_the_corpus_sqlite() {
    the_hooks_of_the_corpus("sqlite");
}

// @verifies GEN-13, MW-2, FR-034-01, FR-034-03, FR-034-04, FR-034-05, FR-034-06, FR-034-07, FR-034-08
#[test]
fn the_hooks_of_the_corpus_postgres() {
    the_hooks_of_the_corpus("postgres");
}

// @verifies GEN-13, MW-2, FR-034-01, FR-034-03, FR-034-04, FR-034-05, FR-034-06, FR-034-07, FR-034-08
#[test]
fn the_hooks_of_the_corpus_mysql() {
    the_hooks_of_the_corpus("mysql");
}

// @verifies MW-1-1, FR-034-02
#[test]
fn a_hook_sees_each_statement_of_a_transaction_sqlite() {
    each_statement_of_a_transaction("sqlite");
}

// @verifies MW-1-1, FR-034-02
#[test]
fn a_hook_sees_each_statement_of_a_transaction_postgres() {
    each_statement_of_a_transaction("postgres");
}

// @verifies MW-1-1, FR-034-02
#[test]
fn a_hook_sees_each_statement_of_a_transaction_mysql() {
    each_statement_of_a_transaction("mysql");
}
