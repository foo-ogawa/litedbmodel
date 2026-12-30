//! What a read gives with every condition left out, and of a NULL, on each database, with the module generated for it. The
//! database is this file's own. Gated like the other live suites:
//!   LITEDBMODEL_LIVEDB=1 cargo test -p livedb_runner --features livedb --test column_requirements

#![cfg(feature = "livedb")]

use std::sync::{Arc, Mutex, MutexGuard};

use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{
    create_middleware, use_middleware, BehaviorError, ConfigDialect, DBConfig, DBConfigOptions,
    DBModel, SqlHookFn, SqlNext, TransactionOptions, Value,
};

use serde_json::json;

#[path = "../src/gen/mysql.rs"]
#[allow(non_camel_case_types, dead_code, clippy::all)] // generated; linted as in livedb_runner (src/main.rs)
#[rustfmt::skip]
mod mysql;
#[path = "../src/gen/postgres.rs"]
#[allow(non_camel_case_types, dead_code, clippy::all)]
#[rustfmt::skip]
mod postgres;
#[path = "../src/gen/sqlite.rs"]
#[allow(non_camel_case_types, dead_code, clippy::all)]
#[rustfmt::skip]
mod sqlite;

const NAME: &str = "scp_columns_rust";

/// The rows of `optionalOnlyFeed`: the id and the status of each.
type Feed = Result<Vec<(i64, Option<String>)>, BehaviorError>;

/// A row of `messageBounds`: the number of the messages, and the times of the first and the last one.
type Bounds = (i64, Option<i64>, Option<i64>);

/// The posts of every user: the id, the title and the subtitle, which the table does not have.
type Subtitles = Result<Vec<(i64, Option<String>, Option<String>)>, BehaviorError>;

/// The generated functions the scenarios call: a condition of `feed` is left out where it is `None`.
#[derive(Clone, Copy)]
struct Module {
    feed: fn(Option<i64>) -> Feed,
    names_of: fn(i64) -> Result<(), BehaviorError>,
    name: fn() -> Result<Option<String>, BehaviorError>,
    bounds: fn(i64) -> Result<Vec<Bounds>, BehaviorError>,
    /// The rows of the documents of [`paper`], alone, in a batch and by an update, and of `texts`, as they are read.
    papers: fn(&[(i64, String)]) -> Papers,
    subtitles: fn() -> Subtitles,
}

/// The id of each row, and the text of its document.
type Papers = Result<Vec<(i64, Option<String>)>, BehaviorError>;

/// A document of every kind of value, and one with other fields: a field with no value is not in it, and one that is null is.
fn paper(other: bool) -> serde_json::Value {
    let (notes, tags, mark) = match other {
        false => (json!({}), json!([]), json!(null)),
        true => (json!({"body": "b"}), json!(["", "水"]), json!("m")),
    };
    json!({
        "title": "水 \"a\\b\" 'c'\n🌱", "part": {"name": "", "notes": {}, "sizes": [0.1, -2.5]}, "notes": notes, "tags": tags,
        "size": 1234.5678, "serial": "9007199254740993", "shown": true, "closed": false, "mark": mark,
    })
}

macro_rules! module {
    ($m:ident) => {
        Module {
            feed: |author| {
                let rows = $m::optionalOnlyFeed(author, None)?;
                Ok(rows.into_iter().map(|row| (row.id, row.status)).collect())
            },
            names_of: |id| $m::namesOf(id).map(|_| ()),
            name: || Ok($m::userWithPosts(1)?.expect("the user 1").name),
            bounds: |since| {
                let rows = $m::messageBounds(since)?;
                Ok(rows
                    .into_iter()
                    .map(|r| (r.n, r.first_at, r.last_at))
                    .collect())
            },
            papers: |texts| {
                let doc = |other: bool| {
                    let some = |text: &str| other.then(|| text.to_string());
                    let notes = |body| $m::PaperNotes { body };
                    let sizes = vec![0.1, -2.5];
                    Some($m::Paper {
                        title: "水 \"a\\b\" 'c'\n🌱".into(),
                        part: $m::PaperPart {
                            name: String::new(),
                            notes: notes(None),
                            sizes,
                        },
                        notes: notes(some("b")),
                        tags: if other {
                            vec!["".into(), "水".into()]
                        } else {
                            vec![]
                        },
                        size: 1234.5678,
                        serial: "9007199254740993".into(),
                        shown: true,
                        closed: false,
                        mark: some("m"),
                    })
                };
                let row = |id, doc| $m::PaperRow { id, doc };
                let rows = vec![
                    row(2, doc(false)),
                    row(3, None),
                    row(4, doc(false)),
                    row(5, None),
                ];
                $m::keepPapers(1, doc(false), rows, 4, doc(true))?;
                let mut read = $m::keepPapers(6, None, vec![], 5, doc(false))?;
                for (id, text) in texts {
                    read.extend($m::keepPaperText(*id, text.clone())?);
                }
                Ok(read.into_iter().map(|row| (row.id, row.doc)).collect())
            },
            subtitles: || {
                let mut all = Vec::new();
                for user in $m::usersWithModelSubtitle()? {
                    for post in user.modelSubtitlePosts()?.iter() {
                        all.push((post.id, post.title.clone(), post.subtitle.clone()));
                    }
                }
                Ok(all)
            },
        }
    };
}

fn env(k: &str, d: &str) -> String {
    let set = std::env::var(k).ok().filter(|s| !s.is_empty());
    set.unwrap_or_else(|| d.to_string())
}

fn config(kind: ConfigDialect, database: &str) -> DBConfig {
    let server = |at: &str, port: &str, user: DBConfig| DBConfig {
        driver: Some(kind),
        host: Some(env(&format!("{at}_HOST"), "127.0.0.1")),
        port: Some(env(&format!("{at}_PORT"), port).parse().unwrap()),
        database: database.into(),
        timeout: env("LITEDBMODEL_ACQUIRE_TIMEOUT_SECS", "").parse().ok(),
        ..user
    };
    let user = |name: (&str, &str), password: &str| DBConfig {
        user: Some(env(name.0, name.1)),
        password: Some(env(password, "testpass")),
        ..DBConfig::default()
    };
    match kind {
        ConfigDialect::Postgres => server(
            "TEST_DB",
            "5433",
            user(("TEST_DB_USER", "testuser"), "TEST_DB_PASSWORD"),
        ),
        ConfigDialect::Mysql => server(
            "TEST_MYSQL",
            "3307",
            user(("TEST_MYSQL_ROOT_USER", "root"), "TEST_MYSQL_ROOT_PASSWORD"),
        ),
        ConfigDialect::Sqlite => {
            let file = format!("{database}-{}.db", std::process::id());
            DBConfig {
                driver: Some(kind),
                database: std::env::temp_dir().join(file).to_str().unwrap().into(),
                ..DBConfig::default()
            }
        }
    }
}

/// Run `statements` on the configured database, and give the first column of the rows of the last one.
fn run(statements: &[String]) -> Vec<Value> {
    Middleware::run(|| {
        let mut last = Vec::new();
        for statement in statements {
            let done = DBModel::execute(statement, &[]);
            last = done
                .unwrap_or_else(|e| panic!("{statement}: {}", e.message))
                .rows;
        }
        last.iter()
            .map(|row| row.get::<Value>("v").unwrap())
            .collect()
    })
}

/// The configuration of the process is one: the tests take turns.
static TURN: Mutex<()> = Mutex::new(());

/// The generated module, with the tables of the corpus made on the database of `kind`.
fn open(kind: ConfigDialect) -> (Module, MutexGuard<'static, ()>) {
    let turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    let own = config(kind, NAME);
    if kind == ConfigDialect::Sqlite {
        let _ = std::fs::remove_file(&own.database);
    } else {
        assert_eq!(
            env("LITEDBMODEL_LIVEDB", ""),
            "1",
            "set LITEDBMODEL_LIVEDB=1 (see livedb-gates.env)"
        );
        let (admin, force) = match kind {
            ConfigDialect::Postgres => (env("TEST_DB_NAME", "testdb"), " WITH (FORCE)"),
            _ => ("mysql".into(), ""),
        };
        DBModel::set_config(config(kind, &admin), DBConfigOptions::default()).unwrap();
        run(&[format!("DROP DATABASE IF EXISTS {NAME}{force}")]);
        run(&[format!("CREATE DATABASE {NAME}")]);
    }
    DBModel::set_config(own, DBConfigOptions::default()).unwrap();
    let corpus = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../conformance/vectors-livedb/livedb.json"
    );
    let corpus: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(corpus).unwrap()).unwrap();
    let schema = corpus["schema"].as_array().unwrap().iter();
    run(&schema
        .map(|s| s.as_str().unwrap().to_string())
        .collect::<Vec<_>>());
    let m = match kind {
        ConfigDialect::Sqlite => module!(sqlite),
        ConfigDialect::Postgres => module!(postgres),
        ConfigDialect::Mysql => module!(mysql),
    };
    (m, turn)
}

fn ok<R>(result: Result<R, BehaviorError>) -> R {
    result.unwrap_or_else(|e| panic!("{}", e.message))
}

fn a_read_with_every_condition_left_out_has_no_where_and_gives_all_the_rows(kind: ConfigDialect) {
    let (m, _turn) = open(kind);
    let sent = Arc::new(Mutex::new(Vec::new()));
    let log = sent.clone();
    let rows = Middleware::run(|| {
        let hook = SqlHookFn(move |sql: &str, params: &[Value], next: &SqlNext| {
            log.lock().unwrap().push((sql.to_string(), params.len()));
            next(sql, params)
        });
        use_middleware(&create_middleware(Some(hook), None::<fn()>));
        ok((m.feed)(None))
    });
    let sent = sent.lock().unwrap();
    assert_eq!((sent.len(), sent[0].1), (1, 0), "{kind:?}: {sent:?}");
    assert!(!sent[0].0.to_uppercase().contains("WHERE"), "{sent:?}");
    let every = run(&["SELECT id AS v FROM conf_posts ORDER BY id".to_string()]);
    assert_eq!(every.len(), 3);
    let ids: Vec<String> = rows.iter().map(|(id, _)| format!("Int({id})")).collect();
    let every: Vec<String> = every.iter().map(|v| format!("{v:?}")).collect();
    assert_eq!(ids, every, "{kind:?}");
}

// @verifies FR-013-02
#[test]
fn a_read_with_every_condition_left_out_has_no_where_and_gives_all_the_rows_sqlite() {
    a_read_with_every_condition_left_out_has_no_where_and_gives_all_the_rows(ConfigDialect::Sqlite);
}

// @verifies FR-013-02
#[test]
fn a_read_with_every_condition_left_out_has_no_where_and_gives_all_the_rows_postgres() {
    a_read_with_every_condition_left_out_has_no_where_and_gives_all_the_rows(
        ConfigDialect::Postgres,
    );
}

// @verifies FR-013-02
#[test]
fn a_read_with_every_condition_left_out_has_no_where_and_gives_all_the_rows_mysql() {
    a_read_with_every_condition_left_out_has_no_where_and_gives_all_the_rows(ConfigDialect::Mysql);
}

fn the_failure_of_a_null_in_a_column_that_holds_none_names_the_column(kind: ConfigDialect) {
    let (m, _turn) = open(kind);
    let sql = "SELECT id AS v FROM conf_names WHERE id = 2 AND name IS NULL";
    assert_eq!(run(&[sql.to_string()]).len(), 1);
    let failure = Middleware::run(|| (m.names_of)(2)).expect_err("the read did not fail");
    let mut words = failure.message.split(|c: char| !c.is_alphanumeric());
    assert!(words.any(|w| w == "name"), "{kind:?}: {}", failure.message);
}

// @verifies FR-019-02
#[test]
fn the_failure_of_a_null_in_a_column_that_holds_none_names_the_column_sqlite() {
    the_failure_of_a_null_in_a_column_that_holds_none_names_the_column(ConfigDialect::Sqlite);
}

// @verifies FR-019-02
#[test]
fn the_failure_of_a_null_in_a_column_that_holds_none_names_the_column_postgres() {
    the_failure_of_a_null_in_a_column_that_holds_none_names_the_column(ConfigDialect::Postgres);
}

// @verifies FR-019-02
#[test]
fn the_failure_of_a_null_in_a_column_that_holds_none_names_the_column_mysql() {
    the_failure_of_a_null_in_a_column_that_holds_none_names_the_column(ConfigDialect::Mysql);
}

fn a_null_in_a_column_that_can_hold_one_is_none(kind: ConfigDialect) {
    let (m, _turn) = open(kind);
    run(&[
        "UPDATE conf_users SET name = NULL WHERE id = 1".to_string(),
        "UPDATE conf_posts SET status = NULL WHERE id = 10".to_string(),
    ]);
    let (name, rows) = Middleware::run(|| (ok((m.name)()), ok((m.feed)(Some(1)))));
    assert_eq!(name, None, "{kind:?}");
    assert_eq!(rows, [(10, None), (11, Some("draft".into()))], "{kind:?}");
    let bounds = Middleware::run(|| ok((m.bounds)(1_000_000_000_000_000)));
    assert_eq!(bounds, [(0, None, None)], "{kind:?}");
}

// @verifies FR-019-03
#[test]
fn a_null_in_a_column_that_can_hold_one_is_none_sqlite() {
    a_null_in_a_column_that_can_hold_one_is_none(ConfigDialect::Sqlite);
}

// @verifies FR-019-03
#[test]
fn a_null_in_a_column_that_can_hold_one_is_none_postgres() {
    a_null_in_a_column_that_can_hold_one_is_none(ConfigDialect::Postgres);
}

// @verifies FR-019-03
#[test]
fn a_null_in_a_column_that_can_hold_one_is_none_mysql() {
    a_null_in_a_column_that_can_hold_one_is_none(ConfigDialect::Mysql);
}

fn a_document_is_read_as_it_was_written_and_a_null_in_one_is_no_null_of_the_column(
    kind: ConfigDialect,
) {
    let (m, _turn) = open(kind);
    // The type a JSON column has there; the table of the corpus is JSON.
    if kind == ConfigDialect::Postgres {
        run(&["ALTER TABLE conf_papers ALTER COLUMN doc TYPE JSONB".to_string()]);
    }
    let mut texts = vec![
        (7, paper(false).to_string()),
        (8, "{}".to_string()),
        (9, "[]".to_string()),
        (10, "null".to_string()),
        (
            11,
            r#"[{"a": [1, null, "null"]}, 9007199254740993]"#.to_string(),
        ),
    ];
    let write = || DBModel::transaction(|| (m.papers)(&texts), TransactionOptions::default());
    let mut read = Middleware::run(|| ok(write()));
    let one = paper(false).to_string();
    let written = [
        (1, one.clone()),
        (2, one.clone()),
        (4, paper(true).to_string()),
        (5, one),
    ];
    texts.extend(written);
    texts.sort();
    read.sort();
    let without: Vec<i64> = read.iter().filter(|r| r.1.is_none()).map(|r| r.0).collect();
    assert_eq!(without, [3, 6], "{kind:?}");
    let parsed = |(id, text): (i64, String)| -> (i64, serde_json::Value) {
        (id, serde_json::from_str(&text).unwrap())
    };
    let read = read.into_iter().filter_map(|(id, doc)| Some((id, doc?)));
    let read: Vec<_> = read.map(parsed).collect();
    let texts: Vec<_> = texts.into_iter().map(parsed).collect();
    assert_eq!(read, texts, "{kind:?}");
    let sql = "SELECT id AS v FROM conf_papers WHERE doc IS NULL ORDER BY id";
    let none = run(&[sql.to_string()]);
    assert_eq!(format!("{none:?}"), "[Int(3), Int(6)]", "{kind:?}");
}

// @verifies FR-011-02
#[test]
fn a_document_is_read_as_it_was_written_and_a_null_in_one_is_no_null_of_the_column_sqlite() {
    a_document_is_read_as_it_was_written_and_a_null_in_one_is_no_null_of_the_column(
        ConfigDialect::Sqlite,
    );
}

// @verifies FR-011-02
#[test]
fn a_document_is_read_as_it_was_written_and_a_null_in_one_is_no_null_of_the_column_postgres() {
    a_document_is_read_as_it_was_written_and_a_null_in_one_is_no_null_of_the_column(
        ConfigDialect::Postgres,
    );
}

// @verifies FR-011-02
#[test]
fn a_document_is_read_as_it_was_written_and_a_null_in_one_is_no_null_of_the_column_mysql() {
    a_document_is_read_as_it_was_written_and_a_null_in_one_is_no_null_of_the_column(
        ConfigDialect::Mysql,
    );
}

fn a_column_the_table_does_not_have_is_none_in_a_row_of_a_relation(kind: ConfigDialect) {
    let (m, _turn) = open(kind);
    let rows = Middleware::run(|| ok((m.subtitles)()));
    let want =
        [(10, "a1"), (11, "a2"), (12, "b1")].map(|(id, title)| (id, Some(title.into()), None));
    assert_eq!(rows, want, "{kind:?}");
}

// @verifies GEN-14-02
#[test]
fn a_column_the_table_does_not_have_is_none_in_a_row_of_a_relation_sqlite() {
    a_column_the_table_does_not_have_is_none_in_a_row_of_a_relation(ConfigDialect::Sqlite);
}

// @verifies GEN-14-02
#[test]
fn a_column_the_table_does_not_have_is_none_in_a_row_of_a_relation_postgres() {
    a_column_the_table_does_not_have_is_none_in_a_row_of_a_relation(ConfigDialect::Postgres);
}

// @verifies GEN-14-02
#[test]
fn a_column_the_table_does_not_have_is_none_in_a_row_of_a_relation_mysql() {
    a_column_the_table_does_not_have_is_none_in_a_row_of_a_relation(ConfigDialect::Mysql);
}
