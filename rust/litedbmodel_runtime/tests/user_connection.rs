//! The generated functions and the transactions on a connection the application opened with a client of its own, on each kind of
//! database: rusqlite, tokio-postgres and sqlx, each behind a [`UserConnection`]. The databases are this file's own. Gated
//! like the other live suites:
//!   LITEDBMODEL_LIVEDB=1 cargo test -p litedbmodel_runtime --features livedb --test user_connection

#![cfg(feature = "livedb")]

mod common;

use std::cell::{Cell, RefCell};
use std::error::Error;
use std::future::Future;
use std::sync::{Arc, Mutex};

use common::env;
use litedbmodel_runtime::{
    create_middleware, use_middleware, with_connection, with_middleware_scope, BehaviorError,
    ConfigDialect, DBConfig, DBConfigOptions, DBModel, IsolationLevel, LogReceiver, Row, RunInfo,
    SqlFailure, SqlHookFn, SqlNext, TransactionOptions, UserConnection, Value,
};
use sqlx::{Column, Connection as _, Row as _, TypeInfo, ValueRef};
use tokio_postgres::types::{private::BytesMut, Format, IsNull, ToSql, Type};

#[path = "../../livedb_runner/src/gen/mysql.rs"]
#[allow(non_camel_case_types, dead_code, clippy::all)] // generated; linted as in livedb_runner (src/main.rs)
#[rustfmt::skip]
mod mysql;
#[path = "../../livedb_runner/src/gen/postgres.rs"]
#[allow(non_camel_case_types, dead_code, clippy::all)]
#[rustfmt::skip]
mod postgres;
#[path = "../../livedb_runner/src/gen/sqlite.rs"]
#[allow(non_camel_case_types, dead_code, clippy::all)]
#[rustfmt::skip]
mod sqlite;

const NAME: &str = "scp_opened_rust";

/// `set_config` names the database and the logger of the process: the tests that call it take turns.
static CONFIGURED: Mutex<()> = Mutex::new(());
const SCHEMA: [&str; 5] = [
    "CREATE TABLE conf_users (id INT PRIMARY KEY, name TEXT, post_count INT NOT NULL DEFAULT 0)",
    "CREATE TABLE conf_posts (id INT PRIMARY KEY, author_id INT NOT NULL, title TEXT NOT NULL, status TEXT, created_at TEXT NOT NULL)",
    "CREATE TABLE conf_tags (id INT PRIMARY KEY, post_id INT NOT NULL, label TEXT)",
    "INSERT INTO conf_users (id, name) VALUES (1, 'Ada')",
    "INSERT INTO conf_posts (id, author_id, title, created_at) VALUES (10, 1, 'first', '2026-01-01'), (11, 1, 'second', '2026-01-02')",
];

// ── the application's clients ───────────────────────────────────────────────────────────────────

struct Sqlite(rusqlite::Connection);

impl Sqlite {
    fn failed(e: rusqlite::Error) -> SqlFailure {
        let code = e.sqlite_error().map(|e| match e.extended_code {
            rusqlite::ffi::SQLITE_CONSTRAINT_PRIMARYKEY => "SQLITE_CONSTRAINT_PRIMARYKEY",
            _ => "SQLITE_ERROR",
        });
        SqlFailure::of_code(code, e.to_string())
    }

    fn bound(params: &[Value]) -> Vec<rusqlite::types::Value> {
        use rusqlite::types::Value as Bound;
        let bind = |param: &Value| match param {
            Value::Null => Bound::Null,
            Value::Bool(b) => Bound::Integer(i64::from(*b)),
            Value::Int(n) => Bound::Integer(*n),
            Value::Float(f) => Bound::Real(*f),
            Value::Str(s) => Bound::Text(s.clone()),
            other => panic!("{other:?}"),
        };
        params.iter().map(bind).collect()
    }
}

impl UserConnection for Sqlite {
    fn dialect(&self) -> ConfigDialect {
        ConfigDialect::Sqlite
    }

    fn query(&self, sql: &str, params: &[Value]) -> Result<Vec<Row>, SqlFailure> {
        use rusqlite::types::ValueRef as Cell;
        let mut statement = self.0.prepare(sql).map_err(Self::failed)?;
        let names: Vec<String> = statement.column_names().map(|n| n.to_string()).collect();
        let rows = statement.query_map(rusqlite::params_from_iter(Self::bound(params)), |row| {
            let cell = |at| match row.get_ref_unwrap(at) {
                Cell::Null => Value::Null,
                Cell::Integer(n) => Value::Int(n),
                Cell::Real(f) => Value::Float(f),
                Cell::Text(s) | Cell::Blob(s) => Value::Str(String::from_utf8(s.to_vec()).unwrap()),
            };
            Ok(Row::new(
                names
                    .iter()
                    .cloned()
                    .enumerate()
                    .map(|(at, name)| (name, cell(at))),
            ))
        });
        rows.and_then(Iterator::collect).map_err(Self::failed)
    }

    fn execute(&self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        let bound = rusqlite::params_from_iter(Self::bound(params));
        let changes = self.0.execute(sql, bound).map_err(Self::failed)?;
        Ok(RunInfo {
            changes: changes as i64,
            last_insert_rowid: self.0.last_insert_rowid(),
        })
    }

    fn in_transaction(&self) -> bool {
        !self.0.is_autocommit()
    }
}

struct Postgres {
    runtime: tokio::runtime::Runtime,
    client: tokio_postgres::Client,
    begun: Cell<bool>,
}

/// A param as its text, which the server reads as the type it gave the param.
#[derive(Debug)]
struct Text<'v>(&'v Value);

impl ToSql for Text<'_> {
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, Box<dyn Error + Sync + Send>> {
        fn text(value: &Value) -> Option<String> {
            Some(match value {
                Value::Null => return None,
                Value::Bool(b) => b.to_string(),
                Value::Int(n) => n.to_string(),
                Value::Float(f) => f.to_string(),
                Value::Str(s) => s.clone(),
                Value::Arr(list) => {
                    let quoted = |s: String| format!("{:?}", s);
                    let items = list.iter().map(|v| text(v).map_or("NULL".into(), quoted));
                    format!("{{{}}}", items.collect::<Vec<_>>().join(","))
                }
                other => panic!("{other:?}"),
            })
        }
        Ok(match text(self.0) {
            None => IsNull::Yes,
            Some(text) => {
                out.extend_from_slice(text.as_bytes());
                IsNull::No
            }
        })
    }

    fn accepts(_: &Type) -> bool {
        true
    }

    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }

    tokio_postgres::types::to_sql_checked!();
}

impl Postgres {
    fn failed(e: tokio_postgres::Error) -> SqlFailure {
        SqlFailure::of_code(
            e.code().map(|c| c.code()),
            format!("{e}: {:?}", e.as_db_error()),
        )
    }

    fn on<T>(
        &self,
        params: &[Value],
        run: impl AsyncFnOnce(&[&(dyn ToSql + Sync)]) -> Result<T, tokio_postgres::Error>,
    ) -> Result<T, SqlFailure> {
        let texts: Vec<Text> = params.iter().map(Text).collect();
        let bound: Vec<&(dyn ToSql + Sync)> = texts.iter().map(|t| t as _).collect();
        self.runtime.block_on(run(&bound)).map_err(Self::failed)
    }
}

impl UserConnection for Postgres {
    fn dialect(&self) -> ConfigDialect {
        ConfigDialect::Postgres
    }

    fn query(&self, sql: &str, params: &[Value]) -> Result<Vec<Row>, SqlFailure> {
        let rows = self.on(params, async |bound| self.client.query(sql, bound).await)?;
        let cell = |row: &tokio_postgres::Row, at: usize| match *row.columns()[at].type_() {
            Type::INT4 => row.get::<_, Option<i32>>(at).map(|n| Value::Int(n.into())),
            Type::INT8 => row.get::<_, Option<i64>>(at).map(Value::Int),
            Type::BOOL => row.get::<_, Option<bool>>(at).map(Value::Bool),
            _ => row.get::<_, Option<String>>(at).map(Value::Str),
        };
        let row = |row: &tokio_postgres::Row| {
            let columns = row.columns().iter().enumerate();
            Row::new(columns.map(|(at, c)| (c.name(), cell(row, at).unwrap_or(Value::Null))))
        };
        Ok(rows.iter().map(row).collect())
    }

    fn execute(&self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        let changes = self.on(params, async |bound| self.client.execute(sql, bound).await)?;
        Ok(RunInfo {
            changes: changes as i64,
            last_insert_rowid: 0,
        })
    }

    fn in_transaction(&self) -> bool {
        self.begun.get()
    }
}

struct Mysql {
    runtime: tokio::runtime::Runtime,
    connection: RefCell<sqlx::MySqlConnection>,
    begun: Cell<bool>,
}

impl Mysql {
    fn failed(e: sqlx::Error) -> SqlFailure {
        let number = e
            .as_database_error()
            .and_then(|e| e.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>())
            .map(|e| e.number().to_string());
        SqlFailure::of_code(number.as_deref(), e.to_string())
    }

    fn bound<'q>(
        sql: &'q str,
        params: &[Value],
    ) -> sqlx::query::Query<'q, sqlx::MySql, sqlx::mysql::MySqlArguments> {
        let query = sqlx::query(sqlx::AssertSqlSafe(sql));
        params.iter().fold(query, |query, param| match param {
            Value::Null => query.bind(None::<String>),
            Value::Bool(b) => query.bind(*b),
            Value::Int(n) => query.bind(*n),
            Value::Float(f) => query.bind(*f),
            Value::Str(s) => query.bind(s.clone()),
            other => panic!("{other:?}"),
        })
    }

    fn on<T>(&self, run: impl Future<Output = Result<T, sqlx::Error>>) -> Result<T, SqlFailure> {
        self.runtime.block_on(run).map_err(Self::failed)
    }
}

impl UserConnection for Mysql {
    fn dialect(&self) -> ConfigDialect {
        ConfigDialect::Mysql
    }

    fn query(&self, sql: &str, params: &[Value]) -> Result<Vec<Row>, SqlFailure> {
        let mut connection = self.connection.borrow_mut();
        let rows = self.on(Self::bound(sql, params).fetch_all(&mut *connection))?;
        let cell = |row: &sqlx::mysql::MySqlRow, at: usize| {
            if row.try_get_raw(at).unwrap().is_null() {
                return Value::Null;
            }
            match row.columns()[at].type_info().name() {
                kind if kind.contains("INT") || kind == "BOOLEAN" => {
                    Value::Int(row.get_unchecked::<i64, _>(at))
                }
                _ => Value::Str(row.get_unchecked::<String, _>(at)),
            }
        };
        let row = |row: &sqlx::mysql::MySqlRow| {
            let columns = row.columns().iter().enumerate();
            Row::new(columns.map(|(at, c)| (c.name(), cell(row, at))))
        };
        Ok(rows.iter().map(row).collect())
    }

    fn execute(&self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        let mut connection = self.connection.borrow_mut();
        let ran = if params.is_empty() {
            // MySQL prepares no BEGIN.
            self.on(sqlx::raw_sql(sqlx::AssertSqlSafe(sql)).execute(&mut *connection))
        } else {
            self.on(Self::bound(sql, params).execute(&mut *connection))
        }?;
        Ok(RunInfo {
            changes: ran.rows_affected() as i64,
            last_insert_rowid: ran.last_insert_id() as i64,
        })
    }

    fn in_transaction(&self) -> bool {
        self.begun.get()
    }
}

// ── the application ─────────────────────────────────────────────────────────────────────────────

type Made<T> = Result<T, BehaviorError>;

/// The generated functions the scenarios call; a tag is of the post 10.
struct Module {
    titles: fn() -> Made<Vec<String>>,
    tag: fn(i64) -> Made<()>,
    /// The tags that were not there.
    new_tags: fn(&[i64]) -> Made<Vec<Vec<i64>>>,
    rename: fn(i64) -> Made<Vec<Vec<i64>>>,
}

macro_rules! module {
    ($m:ident) => {{
        fn tag(id: i64) -> $m::TagRow {
            $m::TagRow {
                id,
                label: Some("new".into()),
                post_id: 10,
            }
        }
        Module {
            titles: || {
                let user = $m::userWithPosts(1)?.expect("the user 1");
                let posts = user.posts()?.iter();
                Ok(posts.filter_map(|post| post.title.clone()).collect())
            },
            tag: |id| $m::createTags(vec![tag(id)]),
            new_tags: |ids| {
                let rows = ids.iter().map(|id| tag(*id)).collect();
                Ok($m::createNewTagsReturning(rows)?.values)
            },
            rename: |id| Ok($m::renamePostReturning("renamed".into(), id)?.values),
        }
    }};
}

fn connect(kind: ConfigDialect, database: &str) -> Box<dyn UserConnection> {
    let runtime = || {
        let mut build = tokio::runtime::Builder::new_multi_thread();
        build.worker_threads(1).enable_all().build().unwrap()
    };
    match kind {
        ConfigDialect::Sqlite => Box::new(Sqlite(rusqlite::Connection::open(database).unwrap())),
        ConfigDialect::Postgres => {
            let runtime = runtime();
            let config = common::pg_conn_string().replace(&env("TEST_DB_NAME", "testdb"), database);
            let connect = tokio_postgres::connect(&config, tokio_postgres::NoTls);
            let (client, connection) = runtime.block_on(connect).unwrap();
            runtime.spawn(connection);
            Box::new(Postgres {
                runtime,
                client,
                begun: Cell::new(false),
            })
        }
        ConfigDialect::Mysql => {
            let runtime = runtime();
            let url = common::mysql_probe_url();
            let url = format!("{}/{database}", url.rsplit_once('/').unwrap().0);
            let connection = runtime
                .block_on(sqlx::MySqlConnection::connect(&url))
                .unwrap();
            Box::new(Mysql {
                runtime,
                connection: RefCell::new(connection),
                begun: Cell::new(false),
            })
        }
    }
}

struct Application {
    kind: ConfigDialect,
    m: Module,
    mine: Box<dyn UserConnection>,
    /// Another connection, which sees what is saved.
    other: Box<dyn UserConnection>,
}

impl Application {
    /// The application, with settings of its own on its connection to the database `name`.
    fn open(kind: ConfigDialect, name: &str) -> Self {
        let mut database = name.to_string();
        if kind == ConfigDialect::Sqlite {
            let file = std::env::temp_dir().join(format!("{name}-{}.db", std::process::id()));
            let _ = std::fs::remove_file(&file);
            database = file.to_str().unwrap().into();
        } else {
            common::require_live_db("LITEDBMODEL_LIVEDB");
            let postgres = kind == ConfigDialect::Postgres;
            let testdb = env("TEST_DB_NAME", "testdb");
            let admin = connect(kind, if postgres { &testdb } else { "mysql" });
            let force = if postgres { " WITH (FORCE)" } else { "" };
            for sql in [
                format!("DROP DATABASE IF EXISTS {name}{force}"),
                format!("CREATE DATABASE {name}"),
            ] {
                admin.execute(&sql, &[]).unwrap();
            }
        }
        let mine = connect(kind, &database);
        let settings: &[&str] = match kind {
            ConfigDialect::Sqlite => &[],
            ConfigDialect::Postgres => &[
                "SET application_name = 'mine'",
                "SET statement_timeout = 54321",
            ],
            ConfigDialect::Mysql => &[
                "SET SESSION time_zone = '+03:00'",
                "SET SESSION lock_wait_timeout = 54321",
            ],
        };
        for sql in SCHEMA.iter().chain(settings) {
            mine.execute(sql, &[]).unwrap();
        }
        Application {
            kind,
            m: match kind {
                ConfigDialect::Sqlite => module!(sqlite),
                ConfigDialect::Postgres => module!(postgres),
                ConfigDialect::Mysql => module!(mysql),
            },
            other: connect(kind, &database),
            mine,
        }
    }

    /// The number of the connection and every setting of it.
    fn settings(&self) -> Vec<Vec<Row>> {
        let queries: &[&str] = match self.kind {
            ConfigDialect::Sqlite => &["PRAGMA foreign_keys", "PRAGMA cache_size", "PRAGMA journal_mode"],
            ConfigDialect::Postgres => &["SELECT pg_backend_pid()", "SELECT name::text, setting FROM pg_settings ORDER BY name"],
            ConfigDialect::Mysql => &["SELECT CONNECTION_ID()", "SHOW SESSION VARIABLES WHERE Variable_name NOT IN ('timestamp', 'gtid_executed', 'statement_id')"],
        };
        let read = queries.iter().map(|sql| self.mine.query(sql, &[]).unwrap());
        read.collect()
    }

    /// The new tags, as `connection` sees them.
    fn tags(connection: &dyn UserConnection) -> Vec<i64> {
        let sql = "SELECT id FROM conf_tags WHERE id >= 900 ORDER BY id";
        let rows = connection.query(sql, &[]).unwrap();
        rows.iter().map(|row| row.get("id").unwrap()).collect()
    }

    /// What `work` gives on the application's connection, and the transaction control it sent.
    fn on<R>(&self, work: impl FnOnce() -> R) -> (R, Vec<String>) {
        let sent = Arc::new(Mutex::new(Vec::new()));
        let log = sent.clone();
        let given = with_connection(&*self.mine, || {
            with_middleware_scope(|| {
                let hook = SqlHookFn(move |sql: &str, params: &[Value], next: &SqlNext| {
                    if ["BEGIN", "COMMIT", "ROLLBACK", "SET"]
                        .iter()
                        .any(|c| sql.starts_with(c))
                    {
                        log.lock().unwrap().push(sql.to_string());
                    }
                    next(sql, params)
                });
                use_middleware(&create_middleware(Some(hook), None::<fn()>));
                work()
            })
        });
        let sent = sent.lock().unwrap().clone();
        (given, sent)
    }

    /// The application begins, or ends, a transaction of its own.
    fn control(&self, sql: &str, begun: &dyn Fn(bool)) {
        self.mine.execute(sql, &[]).unwrap();
        begun(sql == "BEGIN");
    }
}

fn ok<T>(result: Made<T>) -> T {
    result.unwrap_or_else(|e| panic!("{}", e.message))
}

fn once() -> TransactionOptions {
    TransactionOptions::default()
}

fn own_tag(id: i64) -> String {
    format!("INSERT INTO conf_tags (id, label, post_id) VALUES ({id}, 'own', 10)")
}

fn the_calls_run_on_the_connection_the_application_opened_and_leave_it_as_it_was(
    kind: ConfigDialect,
) {
    let app = Application::open(kind, &format!("{NAME}_calls"));
    let (m, before) = (&app.m, app.settings());
    let ((), sent) = app.on(|| {
        assert_eq!(ok((m.titles)()), ["first", "second"], "{kind:?}");
        ok(DBModel::transaction(|| (m.tag)(900), once()));
        let undo = BehaviorError::new("UNDO", "undo");
        let undone = DBModel::transaction(
            || (m.tag)(901).and_then(|()| Err::<(), _>(undo.clone())),
            once(),
        );
        assert_eq!(undone.unwrap_err().message, undo.message);
        ok(DBModel::execute(&own_tag(902), &[]));
        let outside = (m.tag)(903).unwrap_err();
        assert!(
            outside.message.contains("requires a transaction"),
            "{}",
            outside.message
        );
        // It can be used after a failure, outside a transaction and in one.
        let twice = DBModel::execute(&own_tag(902), &[]).err().unwrap();
        let failure =
            std::error::Error::source(&twice).and_then(|e| e.downcast_ref::<SqlFailure>());
        assert_eq!(
            failure.unwrap().kind,
            "constraint_violation",
            "{kind:?}: {}",
            twice.message
        );
        DBModel::transaction(|| (m.tag)(902), once()).unwrap_err();
        // 900 and 902 are there: the keys are those of the others.
        let new = DBModel::transaction(|| (m.new_tags)(&[900, 904, 905, 902]), once());
        assert_eq!(ok(new), [[904], [905]], "{kind:?}");
        let renamed = DBModel::transaction(|| Ok([(m.rename)(10)?, (m.rename)(99)?]), once());
        assert_eq!(ok(renamed), [vec![vec![10]], vec![]], "{kind:?}");
    });
    let (begin, commit, rollback) = ("BEGIN", "COMMIT", "ROLLBACK");
    let control = [
        begin, commit, begin, rollback, begin, rollback, begin, commit, begin, commit,
    ];
    assert_eq!(sent, control, "{kind:?}");
    assert_eq!(
        Application::tags(&*app.other),
        [900, 902, 904, 905],
        "{kind:?}"
    );
    assert_eq!(app.settings(), before, "{kind:?}");
}

// @verifies FR-042-01, FR-042-02
#[test]
fn the_calls_run_on_the_connection_the_application_opened_and_leave_it_as_it_was_sqlite() {
    the_calls_run_on_the_connection_the_application_opened_and_leave_it_as_it_was(
        ConfigDialect::Sqlite,
    );
}

// @verifies FR-042-01, FR-042-02
#[test]
fn the_calls_run_on_the_connection_the_application_opened_and_leave_it_as_it_was_postgres() {
    the_calls_run_on_the_connection_the_application_opened_and_leave_it_as_it_was(
        ConfigDialect::Postgres,
    );
}

// @verifies FR-042-01, FR-042-02
#[test]
fn the_calls_run_on_the_connection_the_application_opened_and_leave_it_as_it_was_mysql() {
    the_calls_run_on_the_connection_the_application_opened_and_leave_it_as_it_was(
        ConfigDialect::Mysql,
    );
}

fn a_transaction_the_application_began_stays_its_own(app: &Application, begun: &dyn Fn(bool)) {
    let (kind, m) = (app.kind, &app.m);
    app.control("BEGIN", begun);
    let ((), sent) = app.on(|| {
        ok((m.tag)(911));
        ok(DBModel::execute(&own_tag(912), &[]));
        assert_eq!(ok((m.new_tags)(&[911, 913])), [[913]], "{kind:?}");
        let returned = ok(DBModel::query(
            "DELETE FROM conf_tags WHERE id = 912 RETURNING id",
            &[],
        ));
        assert_eq!(returned[0].get::<i64>("id").unwrap(), 912, "{kind:?}");
        let refused = DBModel::transaction(|| (m.tag)(914), once()).unwrap_err();
        assert!(
            refused
                .message
                .contains("cannot start a transaction within a transaction"),
            "{}",
            refused.message
        );
    });
    assert!(sent.is_empty(), "{kind:?}: {sent:?}");
    assert_eq!(Application::tags(&*app.mine), [911, 913], "{kind:?}");
    app.control("ROLLBACK", begun);
    assert!(Application::tags(&*app.mine).is_empty(), "{kind:?}");
    app.control("BEGIN", begun);
    app.on(|| ok((m.tag)(915)));
    app.control("COMMIT", begun);
    assert_eq!(Application::tags(&*app.other), [915], "{kind:?}");
}

/// [`a_transaction_the_application_began_stays_its_own`] on a client that does not say whether a transaction is open: the
/// application keeps it.
fn a_transaction_the_application_keeps_stays_its_own(kind: ConfigDialect) {
    let mut app = Application::open(kind, &format!("{NAME}_own"));
    let begun = std::rc::Rc::new(Cell::new(false));
    app.mine = Box::new(Kept(app.mine, begun.clone()));
    a_transaction_the_application_began_stays_its_own(&app, &|open| begun.set(open));
}

// @verifies FR-042-02
#[test]
fn a_transaction_the_application_began_stays_its_own_sqlite() {
    let app = Application::open(ConfigDialect::Sqlite, &format!("{NAME}_own"));
    a_transaction_the_application_began_stays_its_own(&app, &|_| {});
}

// @verifies FR-042-02
#[test]
fn a_transaction_the_application_began_stays_its_own_postgres() {
    a_transaction_the_application_keeps_stays_its_own(ConfigDialect::Postgres);
}

// @verifies FR-042-02
#[test]
fn a_transaction_the_application_began_stays_its_own_mysql() {
    a_transaction_the_application_keeps_stays_its_own(ConfigDialect::Mysql);
}

/// A connection whose application keeps whether it has a transaction open.
struct Kept(Box<dyn UserConnection>, std::rc::Rc<Cell<bool>>);

impl UserConnection for Kept {
    fn dialect(&self) -> ConfigDialect {
        self.0.dialect()
    }
    fn query(&self, sql: &str, params: &[Value]) -> Result<Vec<Row>, SqlFailure> {
        self.0.query(sql, params)
    }
    fn execute(&self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        self.0.execute(sql, params)
    }
    fn in_transaction(&self) -> bool {
        self.1.get()
    }
}

fn a_transaction_on_the_connection_runs_again_after_a_deadlock_and_has_its_isolation_level(
    kind: ConfigDialect,
    deadlock: &str,
) {
    let app = Application::open(kind, &format!("{NAME}_again"));
    let tries = Cell::new(0);
    let serializable = TransactionOptions {
        isolation: Some(IsolationLevel::Serializable),
        ..once()
    };
    let work = || {
        tries.set(tries.get() + 1);
        (app.m.tag)(920)?;
        if tries.get() == 1 {
            DBModel::execute(deadlock, &[])?;
        }
        Ok(())
    };
    let (done, sent) = app.on(|| DBModel::transaction(work, serializable));
    ok(done);
    let level = "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE";
    let one = |end| match kind {
        ConfigDialect::Postgres => ["BEGIN", level, end],
        _ => [level, "BEGIN", end],
    };
    assert_eq!(sent, [one("ROLLBACK"), one("COMMIT")].concat(), "{kind:?}");
    assert_eq!(Application::tags(&*app.other), [920], "{kind:?}");
}

// @verifies FR-042-02
#[test]
fn a_transaction_on_the_connection_runs_again_after_a_deadlock_and_has_its_isolation_level_postgres(
) {
    a_transaction_on_the_connection_runs_again_after_a_deadlock_and_has_its_isolation_level(
        ConfigDialect::Postgres,
        "DO $$ BEGIN RAISE EXCEPTION 'again' USING ERRCODE = '40P01'; END $$",
    );
}

// @verifies FR-042-02
#[test]
fn a_transaction_on_the_connection_runs_again_after_a_deadlock_and_has_its_isolation_level_mysql() {
    a_transaction_on_the_connection_runs_again_after_a_deadlock_and_has_its_isolation_level(
        ConfigDialect::Mysql,
        "SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO = 1213, MESSAGE_TEXT = 'again'",
    );
}

/// The configuration is of the same database: a statement that did not stay on the connection would run.
fn a_transaction_whose_given_connection_breaks_fails_and_runs_on_no_other(
    config: DBConfig,
    ask: &str,
    end: &str,
) {
    let _turn = CONFIGURED.lock().unwrap_or_else(|e| e.into_inner());
    let kind = config.driver.unwrap();
    let app = Application::open(kind, &config.database);
    DBModel::set_config(config, DBConfigOptions::default()).unwrap();
    let runs = Cell::new(0);
    let work = || {
        runs.set(runs.get() + 1);
        (app.m.tag)(930)?;
        let id: i64 = DBModel::execute(ask, &[])?.rows[0].get("id").unwrap();
        let ended = app.other.execute(&end.replace("{}", &id.to_string()), &[]);
        ended.unwrap();
        std::thread::sleep(std::time::Duration::from_millis(100));
        (app.m.tag)(931)
    };
    let ((), _) = app.on(|| {
        assert!(DBModel::transaction(work, once()).is_err(), "{kind:?}");
        assert!(DBModel::execute(ask, &[]).is_err(), "{kind:?}");
    });
    assert_eq!(runs.get(), 1, "{kind:?}");
    assert_eq!(Application::tags(&*app.other), [0; 0], "{kind:?}");
}

// @verifies FR-042-02
#[test]
fn a_transaction_whose_given_connection_breaks_fails_and_runs_on_no_other_postgres() {
    let config = DBConfig {
        driver: Some(ConfigDialect::Postgres),
        host: Some(env("TEST_DB_HOST", "127.0.0.1")),
        port: Some(env("TEST_DB_PORT", "5433").parse().unwrap()),
        database: format!("{NAME}_breaks"),
        user: Some(env("TEST_DB_USER", "testuser")),
        password: Some(env("TEST_DB_PASSWORD", "testpass")),
        ..DBConfig::default()
    };
    a_transaction_whose_given_connection_breaks_fails_and_runs_on_no_other(
        config,
        "SELECT pg_backend_pid() AS id",
        "SELECT pg_terminate_backend({}, 5000)",
    );
}

// @verifies FR-042-02
#[test]
fn a_transaction_whose_given_connection_breaks_fails_and_runs_on_no_other_mysql() {
    let config = DBConfig {
        driver: Some(ConfigDialect::Mysql),
        host: Some(env("TEST_MYSQL_HOST", "127.0.0.1")),
        port: Some(env("TEST_MYSQL_PORT", "3307").parse().unwrap()),
        database: format!("{NAME}_breaks"),
        user: Some(env("TEST_MYSQL_ROOT_USER", "root")),
        password: Some(env("TEST_MYSQL_ROOT_PASSWORD", "rootpass")),
        ..DBConfig::default()
    };
    a_transaction_whose_given_connection_breaks_fails_and_runs_on_no_other(
        config,
        "SELECT CONNECTION_ID() AS id",
        "KILL {}",
    );
}

/// The statements the connection of the application is given.
struct Given {
    connection: Box<dyn UserConnection>,
    got: RefCell<Vec<(String, Vec<Value>)>>,
}

impl UserConnection for Given {
    fn dialect(&self) -> ConfigDialect {
        self.connection.dialect()
    }

    fn query(&self, sql: &str, params: &[Value]) -> Result<Vec<Row>, SqlFailure> {
        self.got.borrow_mut().push((sql.into(), params.to_vec()));
        self.connection.query(sql, params)
    }

    fn execute(&self, sql: &str, params: &[Value]) -> Result<RunInfo, SqlFailure> {
        self.got.borrow_mut().push((sql.into(), params.to_vec()));
        self.connection.execute(sql, params)
    }

    fn in_transaction(&self) -> bool {
        self.connection.in_transaction()
    }
}

#[derive(Default)]
struct Log(Mutex<String>);

impl LogReceiver for Log {
    fn debug(&self, message: &str, args: &[&dyn std::fmt::Debug]) {
        let line = format!("{message} {args:?}\n");
        self.0.lock().unwrap().push_str(&line);
    }
    fn info(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
    fn warn(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
    fn error(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
}

/// A hook and the logger are given each statement and its params as the client of the application gets them: a list is an
/// array of PostgreSQL, and its JSON text on SQLite. On MySQL the rows of a write are one text too, and a key is a param of its own.
fn the_statement_a_hook_and_the_logger_are_given_is_the_one_the_client_gets(kind: ConfigDialect) {
    let _turn = CONFIGURED.lock().unwrap_or_else(|e| e.into_inner());
    let app = Application::open(kind, "scp_statements_rust");
    let mine = Given {
        connection: app.mine,
        got: RefCell::default(),
    };
    let log = Arc::new(Log::default());
    let config = DBConfig {
        driver: Some(ConfigDialect::Sqlite),
        database: ":memory:".into(),
        ..DBConfig::default()
    };
    let options = DBConfigOptions {
        logger: Some(log.clone()),
        ..DBConfigOptions::default()
    };
    DBModel::set_config(config, options).unwrap();
    let hooked = Arc::new(Mutex::new(Vec::new()));
    let seen = hooked.clone();
    with_middleware_scope(|| {
        let hook = SqlHookFn(move |sql: &str, params: &[Value], next: &SqlNext| {
            let given = (sql.to_string(), params.to_vec());
            seen.lock().unwrap().push(given);
            next(sql, params)
        });
        use_middleware(&create_middleware(Some(hook), None::<fn()>));
        with_connection(&mine, || {
            assert_eq!(ok((app.m.titles)()), ["first", "second"]);
            ok(DBModel::transaction(|| (app.m.tag)(900), once()));
        });
    });
    let got = mine.got.into_inner();
    assert_eq!(*hooked.lock().unwrap(), got);
    let logged = log.0.lock().unwrap().clone();
    let mut lists = 0;
    for (sql, params) in got.iter().filter(|(_, params)| !params.is_empty()) {
        let line = format!("SQL: {sql} {params:?}\n");
        assert!(logged.contains(&line), "{line} is not in {logged}");
        lists += (params.iter())
            .filter(|p| match p {
                Value::Arr(_) => kind == ConfigDialect::Postgres,
                Value::Str(s) => kind != ConfigDialect::Postgres && s.starts_with('['),
                _ => false,
            })
            .count();
    }
    // The keys of the relations, and the rows of the write.
    let least = if kind == ConfigDialect::Mysql { 1 } else { 2 };
    assert!(lists >= least, "{got:?}");
}

// @verifies FR-022-03
#[test]
fn the_statement_a_hook_and_the_logger_are_given_is_the_one_the_client_gets_sqlite() {
    the_statement_a_hook_and_the_logger_are_given_is_the_one_the_client_gets(ConfigDialect::Sqlite);
}

// @verifies FR-022-03
#[test]
fn the_statement_a_hook_and_the_logger_are_given_is_the_one_the_client_gets_postgres() {
    the_statement_a_hook_and_the_logger_are_given_is_the_one_the_client_gets(
        ConfigDialect::Postgres,
    );
}

// @verifies FR-022-03
#[test]
fn the_statement_a_hook_and_the_logger_are_given_is_the_one_the_client_gets_mysql() {
    the_statement_a_hook_and_the_logger_are_given_is_the_one_the_client_gets(ConfigDialect::Mysql);
}
