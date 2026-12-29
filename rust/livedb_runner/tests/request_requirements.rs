//! What a request, a transaction and a writer do, on each database, with the module generated for it and the configuration of
//! [`DBModel`]. The databases are this file's own: a writer, and a reader that never gets its writes. Gated like the other
//! live suites:
//!   LITEDBMODEL_LIVEDB=1 cargo test -p livedb_runner --features livedb --test request_requirements

#![cfg(feature = "livedb")]

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{
    create_middleware, remove_middleware, use_middleware, AcquiredConnection, BehaviorError,
    ConfigDialect, DBConfig, DBConfigOptions, DBModel, FromColumn, LogReceiver, SqlError,
    SqlFailure, SqlHookFn, SqlNext, TransactionOptions, Value,
};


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

const WRITER: &str = "scp_requirements_rust";
const READER: &str = "scp_requirements_rust_reader";

fn env(k: &str, d: &str) -> String {
    let set = std::env::var(k).ok().filter(|s| !s.is_empty());
    set.unwrap_or_else(|| d.to_string())
}

type Done = Result<(), BehaviorError>;
type Read = dyn Fn() -> Result<String, BehaviorError> + Sync;
type User = (String, String, Vec<i64>);
/// The titles, or the text of the failure.
type Uses = Result<Vec<String>, String>;
type EightUses<'a> = dyn Fn() -> Vec<Uses> + 'a;
type OnUses<'a> = &'a dyn Fn(&EightUses);
/// The labels of the badges of a member, and its items in the other database.
type Member = (Vec<String>, Vec<i64>);
type Reread = fn(&dyn Fn()) -> Result<[Vec<i64>; 3], BehaviorError>;

/// The generated functions the scenarios call; `user` gives the name of a user, the title of its first post and the new
/// tags of that post.
#[derive(Clone, Copy)]
struct Module {
    create_post: fn(i64) -> Done,
    create_tag: fn(i64) -> Done,
    rename_post: fn(i64) -> Done,
    move_tag: fn(i64) -> Done,
    remove_post: fn(i64) -> Done,
    user: fn() -> Result<User, BehaviorError>,
    is_user: fn() -> Result<bool, BehaviorError>,
    posts: fn() -> Done,
    posts_by_ids: fn() -> Done,
    /// Gives its argument what eight uses at the same time of the posts of the users 1, 2 and 3 are given.
    live_posts: fn(OnUses) -> Done,
    /// The badges and the items in the other database, of the members 1 and 2.
    members: fn() -> Result<Vec<Member>, BehaviorError>,
    lock_post: fn() -> Done,
    lock_post_by_id: fn() -> Done,
    share_post: fn() -> Done,
    /// The new tags of the post 10 as its relation has them: at first, after the change, and once the relations were cleared.
    reread: Reread,
}

macro_rules! module {
    ($m:ident) => {
        Module {
            create_post: |id| {
                let day = "2024-01-01".to_string();
                $m::createPost(id, 1, "t".into(), "live".into(), day)
            },
            create_tag: |id| {
                let label = Some("new".to_string());
                $m::createTags(vec![$m::TagRow {
                    id,
                    label,
                    post_id: 10,
                }])
            },
            rename_post: |id| $m::renamePost("t".into(), id),
            move_tag: |id| {
                let label = "moved".to_string();
                $m::moveTags(vec![$m::TagMove { id, label }]).map(|_| ())
            },
            remove_post: |id| $m::removePost(id),
            user: || {
                let user = $m::userWithPosts(1)?.expect("the user 1");
                let post = &user.posts()?[0];
                let tags = post.tags()?.iter().map(|t| t.id).filter(|id| *id >= 900);
                let text = |of: &Option<String>| of.clone().unwrap();
                Ok((text(&user.name), text(&post.title), tags.collect()))
            },
            is_user: || Ok($m::userWithPosts(1)?.is_some()),
            posts: || $m::posts(1).map(|_| ()),
            posts_by_ids: || $m::postsByIds(vec![10, 11]).map(|_| ()),
            live_posts: |body| {
                let users = $m::usersIn(vec![1, 2, 3])?;
                let titles = |user: &$m::ConfUser| {
                    let posts = user.livePosts().map_err(|e| e.message)?;
                    Ok(posts.iter().map(|p| p.title.clone().unwrap()).collect())
                };
                body(&|| {
                    std::thread::scope(|s| {
                        let of = |n: usize| {
                            let user = &users[n % 3];
                            s.spawn(move || Middleware::run(|| titles(user)))
                        };
                        let uses: Vec<_> = (0..8).map(of).collect();
                        uses.into_iter().map(|u| u.join().unwrap()).collect()
                    })
                });
                Ok(())
            },
            members: || {
                let members = $m::membersIn(vec![1, 2])?;
                let of = |member: &$m::ConfMember| {
                    let labels = member.badges()?.iter().map(|b| b.label.clone().unwrap());
                    let labels = labels.collect();
                    let ids = member.otherItems()?.iter().map(|i| i.id).collect();
                    Ok((labels, ids))
                };
                members.iter().map(of).collect()
            },
            lock_post: || $m::postsForUpdate(10).map(|_| ()),
            lock_post_by_id: || $m::postsByIdsForUpdate(vec![10]).map(|_| ()),
            share_post: || $m::postsForShare(10).map(|_| ()),
            reread: |change| {
                let post = &$m::postsByIds(vec![10])?[0];
                let new = || -> Result<Vec<i64>, BehaviorError> {
                    let ids = post.tags()?.iter().map(|t| t.id);
                    Ok(ids.filter(|id| *id >= 900).collect())
                };
                let first = new()?;
                change();
                let kept = new()?;
                post.clear_relations();
                Ok([first, kept, new()?])
            },
        }
    };
}

/// The databases of one kind: the configuration of each, and the generated module.
struct Database {
    m: Module,
    writer: DBConfig,
    reader: DBConfig,
    _turn: MutexGuard<'static, ()>,
}

/// The configuration of the process is one: the tests take turns.
static TURN: Mutex<()> = Mutex::new(());

fn config(kind: ConfigDialect, database: &str) -> DBConfig {
    let server = |host: &str, port: (&str, &str), user: (&str, &str), password: &str| DBConfig {
        driver: Some(kind),
        host: Some(env(host, "127.0.0.1")),
        port: Some(env(port.0, port.1).parse().unwrap()),
        database: database.into(),
        user: Some(env(user.0, user.1)),
        password: Some(env(password, "testpass")),
        // Where nothing listens, MySQL is tried until the wait ends: the run gate shortens it.
        timeout: env("LITEDBMODEL_ACQUIRE_TIMEOUT_SECS", "").parse().ok(),
        ..DBConfig::default()
    };
    match kind {
        ConfigDialect::Postgres => server(
            "TEST_DB_HOST",
            ("TEST_DB_PORT", "5433"),
            ("TEST_DB_USER", "testuser"),
            "TEST_DB_PASSWORD",
        ),
        ConfigDialect::Mysql => server(
            "TEST_MYSQL_HOST",
            ("TEST_MYSQL_PORT", "3307"),
            ("TEST_MYSQL_ROOT_USER", "root"),
            "TEST_MYSQL_ROOT_PASSWORD",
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

/// Run `statements` on the database of `config` by themselves, and give the first column of the rows of the last one: on a
/// thread of its own, so the request of the test is not part of it.
fn apart(config: &DBConfig, statements: Vec<String>) -> Vec<String> {
    let config = config.clone();
    let name = format!("apart-{}", config.database);
    let work = move || {
        let options = DBConfigOptions {
            connection: Some(name),
            ..DBConfigOptions::default()
        };
        let base = DBModel::create_db_base(config, options).expect("another connection");
        Middleware::run(|| {
            let mut last = Vec::new();
            for statement in &statements {
                let done = base.execute(statement, &[]);
                last = done
                    .unwrap_or_else(|e| panic!("{statement}: {}", e.message))
                    .rows;
            }
            last.iter().map(|row| text(row.get("v").unwrap())).collect()
        })
    };
    std::thread::spawn(work).join().unwrap()
}

fn text(value: Value) -> String {
    match value {
        Value::Str(s) => s,
        Value::Int(n) => n.to_string(),
        other => panic!("{other:?}"),
    }
}

impl Database {
    fn open(kind: ConfigDialect) -> Database {
        let turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
        let (writer, reader) = (config(kind, WRITER), config(kind, READER));
        if kind == ConfigDialect::Sqlite {
            for file in [&writer, &reader] {
                let _ = std::fs::remove_file(&file.database);
            }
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
            let admin = config(kind, &admin);
            // There has to be a configuration before another base is made.
            DBModel::set_config(admin.clone(), DBConfigOptions::default()).unwrap();
            for name in [READER, WRITER] {
                let drop = format!("DROP DATABASE IF EXISTS {name}{force}");
                let create = format!("CREATE DATABASE {name}");
                apart(&admin, vec![drop, create]);
            }
        }
        DBModel::set_config(writer.clone(), DBConfigOptions::default()).unwrap();
        let corpus = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../conformance/vectors-livedb/livedb.json"
        );
        let corpus: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(corpus).unwrap()).unwrap();
        for (word, config) in [("reader", &reader), ("writer", &writer)] {
            let schema = corpus["schema"].as_array().unwrap().iter();
            let mut all: Vec<String> = schema.map(|s| s.as_str().unwrap().to_string()).collect();
            all.push(format!("UPDATE conf_users SET name = '{word}'"));
            all.push(format!("UPDATE conf_posts SET title = '{word}'"));
            apart(config, all);
        }
        let m = match kind {
            ConfigDialect::Sqlite => module!(sqlite),
            ConfigDialect::Postgres => module!(postgres),
            ConfigDialect::Mysql => module!(mysql),
        };
        Database {
            m,
            writer,
            reader,
            _turn: turn,
        }
    }

    /// The first column (`v`) of the rows, as another connection sees them.
    fn see(&self, sql: &str) -> Vec<String> {
        apart(&self.writer, vec![sql.to_string()])
    }

    fn tags(&self) -> Vec<String> {
        self.see("SELECT id AS v FROM conf_tags WHERE id >= 900 ORDER BY id")
    }
}

fn ok<R>(result: Result<R, BehaviorError>) -> R {
    result.unwrap_or_else(|e| panic!("{}", e.message))
}

fn transaction<R>(f: impl Fn() -> Result<R, BehaviorError>) -> Result<R, BehaviorError> {
    DBModel::transaction(f, TransactionOptions::default())
}

fn undone(work: impl Fn() -> Done) {
    let undo = || Err::<(), _>(BehaviorError::new("UNDO", "undo".to_string()));
    let failure = transaction(|| work().and_then(|()| undo())).unwrap_err();
    assert_eq!(
        (failure.code.as_ref(), failure.message.as_str()),
        ("UNDO", "undo")
    );
}

/// What `work` gives in a request on another thread, while this one goes on.
fn other_request<R: Send>(
    work: impl Fn() -> Result<R, BehaviorError> + Sync,
) -> Result<R, BehaviorError> {
    std::thread::scope(|s| s.spawn(|| Middleware::run(&work)).join().unwrap())
}

/// End the session the statements of the request run on, from outside.
fn breaks(db: &Database, kind: ConfigDialect) -> Done {
    let postgres = kind == ConfigDialect::Postgres;
    let ask = if postgres {
        "SELECT pg_backend_pid() AS id"
    } else {
        "SELECT CONNECTION_ID() AS id"
    };
    let id = text(DBModel::execute(ask, &[])?.rows[0].get("id").unwrap());
    let end = if postgres {
        format!("SELECT pg_terminate_backend({id}, 5000)::text AS v")
    } else {
        format!("KILL {id}")
    };
    apart(&db.writer, vec![end]);
    std::thread::sleep(Duration::from_millis(100));
    Ok(())
}

fn a_connection_that_broke_before_the_begin_is_replaced_and_one_that_breaks_later_is_not(
    kind: ConfigDialect,
) {
    let db = Database::open(kind);
    let breaks = || breaks(&db, kind);
    let runs = Mutex::new(0);
    let once = |work: &dyn Fn() -> Done| {
        let options = TransactionOptions {
            retry_on_error: false,
            retry_limit: 1,
            ..TransactionOptions::default()
        };
        let counted = || {
            *runs.lock().unwrap() += 1;
            work()
        };
        DBModel::transaction(counted, options)
    };
    Middleware::run(|| {
        ok(breaks());
        ok(once(&|| (db.m.create_tag)(900)));
        assert_eq!(
            (*runs.lock().unwrap(), db.tags()),
            (1, vec!["900".to_string()])
        );
        let failed = once(&|| {
            (db.m.create_tag)(901)?;
            breaks()?;
            (db.m.create_tag)(902)
        });
        assert!(failed.is_err());
        assert_eq!(
            (*runs.lock().unwrap(), db.tags()),
            (2, vec!["900".to_string()])
        );
    });
}

// @verifies TX-4, FR-040
#[test]
fn a_connection_that_broke_before_the_begin_is_replaced_and_one_that_breaks_later_is_not_postgres()
{
    a_connection_that_broke_before_the_begin_is_replaced_and_one_that_breaks_later_is_not(
        ConfigDialect::Postgres,
    );
}

// @verifies TX-4, FR-040
#[test]
fn a_connection_that_broke_before_the_begin_is_replaced_and_one_that_breaks_later_is_not_mysql() {
    a_connection_that_broke_before_the_begin_is_replaced_and_one_that_breaks_later_is_not(
        ConfigDialect::Mysql,
    );
}

fn a_connection_that_was_given_is_not_replaced_when_it_breaks(kind: ConfigDialect) {
    let db = Database::open(kind);
    let runs = Mutex::new(0);
    let on = |before: &dyn Fn() -> Done, inside: &dyn Fn() -> Done| {
        let options = TransactionOptions {
            connection: Some(DBModel::acquire_connection().unwrap()),
            ..TransactionOptions::default()
        };
        ok(before());
        let work = || {
            *runs.lock().unwrap() += 1;
            (db.m.create_tag)(900)?;
            inside()?;
            (db.m.create_tag)(901)
        };
        assert!(DBModel::transaction(work, options).is_err());
        *runs.lock().unwrap()
    };
    let (breaks, stays) = (|| breaks(&db, kind), || Ok(()));
    let deadlock = || {
        breaks()?;
        Err(BehaviorError::new("TEST", "deadlock detected"))
    };
    let fails = || {
        breaks()?;
        assert!(DBModel::execute("SELECT 1 AS one", &[]).is_err());
        Ok(())
    };
    Middleware::run(|| {
        assert_eq!(on(&breaks, &stays), 0);
        assert_eq!(on(&fails, &stays), 0); // the request has another one by now
        assert_eq!(on(&stays, &breaks), 1);
        assert_eq!(on(&stays, &deadlock), 2); // it breaks, and the ROLLBACK shows it
    });
    assert!(db.tags().is_empty());
}

// @verifies TX-4, FR-033-03
#[test]
fn a_connection_that_was_given_is_not_replaced_when_it_breaks_postgres() {
    a_connection_that_was_given_is_not_replaced_when_it_breaks(ConfigDialect::Postgres);
}

// @verifies TX-4, FR-033-03
#[test]
fn a_connection_that_was_given_is_not_replaced_when_it_breaks_mysql() {
    a_connection_that_was_given_is_not_replaced_when_it_breaks(ConfigDialect::Mysql);
}

// @verifies CONF-8, CONF-10
#[test]
fn text_goes_in_utf8_whatever_encoding_the_database_gives_its_clients_postgres() {
    let db = Database::open(ConfigDialect::Postgres);
    let latin = format!("ALTER DATABASE {WRITER} SET client_encoding = 'LATIN1'");
    apart(&db.writer, vec![latin]);
    DBModel::set_config(db.writer.clone(), DBConfigOptions::default()).unwrap(); // connections made anew
    let sent = "日本語é𠮷";
    let write = || {
        let statement = "UPDATE conf_posts SET title = ? WHERE id = 10 RETURNING title";
        let written = DBModel::execute(statement, &[Value::Str(sent.into())])?;
        Ok(text(written.rows[0].get("title").unwrap()))
    };
    assert_eq!(ok(Middleware::run(|| transaction(write))), sent);
    let bytes: String = sent.bytes().map(|b| format!("{b:02x}")).collect();
    let stored =
        "SELECT encode(convert_to(title, 'UTF8'), 'hex') AS v FROM conf_posts WHERE id = 10";
    assert_eq!(db.see(stored), [bytes]);
}

fn a_write_outside_a_transaction_fails_and_sends_nothing(kind: ConfigDialect) {
    let db = Database::open(kind);
    let sent = Arc::new(Mutex::new(Vec::new()));
    let log = sent.clone();
    Middleware::run(|| {
        let hook = SqlHookFn(move |sql: &str, params: &[Value], next: &SqlNext| {
            log.lock().unwrap().push(sql.to_string());
            next(sql, params)
        });
        use_middleware(&create_middleware(Some(hook), None::<fn()>));
        let m = db.m;
        for (name, write) in [
            ("create", m.create_post),
            ("createMany", m.create_tag),
            ("update", m.rename_post),
            ("updateMany", m.move_tag),
            ("delete", m.remove_post),
        ] {
            let failure = write(10).expect_err(name);
            let said = &failure.message;
            assert!(said.contains("requires a transaction"), "{name}: {said}");
            let cause = failure.cause.expect(name);
            assert!(format!("{cause:?}").contains("write_outside_transaction"));
        }
    });
    assert!(sent.lock().unwrap().is_empty(), "{:?}", sent.lock());
}

// @verifies FR-008-02, FR-008-04, TX-9-01
#[test]
fn a_write_outside_a_transaction_fails_and_sends_nothing_sqlite() {
    a_write_outside_a_transaction_fails_and_sends_nothing(ConfigDialect::Sqlite);
}

// @verifies FR-008-02, FR-008-04, TX-9-01
#[test]
fn a_write_outside_a_transaction_fails_and_sends_nothing_postgres() {
    a_write_outside_a_transaction_fails_and_sends_nothing(ConfigDialect::Postgres);
}

// @verifies FR-008-02, FR-008-04, TX-9-01
#[test]
fn a_write_outside_a_transaction_fails_and_sends_nothing_mysql() {
    a_write_outside_a_transaction_fails_and_sends_nothing(ConfigDialect::Mysql);
}

fn a_write_among_the_reads_that_go_to_the_writer_fails_and_sends_nothing(kind: ConfigDialect) {
    let db = Database::open(kind);
    let sent = Arc::new(Mutex::new(Vec::new()));
    let log = sent.clone();
    Middleware::run(|| {
        let hook = SqlHookFn(move |sql: &str, params: &[Value], next: &SqlNext| {
            log.lock().unwrap().push(sql.to_string());
            next(sql, params)
        });
        use_middleware(&create_middleware(Some(hook), None::<fn()>));
        let failure = ok(DBModel::with_writer(|| (db.m.create_tag)(900))).unwrap_err();
        let cause = failure.cause.expect(&failure.message);
        assert!(
            format!("{cause:?}").contains("write_in_read_only_context"),
            "{cause:?}"
        );
    });
    assert!(sent.lock().unwrap().is_empty(), "{:?}", sent.lock());
    assert!(db.tags().is_empty());
}

// @verifies FR-008-03
#[test]
fn a_write_among_the_reads_that_go_to_the_writer_fails_and_sends_nothing_sqlite() {
    a_write_among_the_reads_that_go_to_the_writer_fails_and_sends_nothing(ConfigDialect::Sqlite);
}

// @verifies FR-008-03
#[test]
fn a_write_among_the_reads_that_go_to_the_writer_fails_and_sends_nothing_postgres() {
    a_write_among_the_reads_that_go_to_the_writer_fails_and_sends_nothing(ConfigDialect::Postgres);
}

// @verifies FR-008-03
#[test]
fn a_write_among_the_reads_that_go_to_the_writer_fails_and_sends_nothing_mysql() {
    a_write_among_the_reads_that_go_to_the_writer_fails_and_sends_nothing(ConfigDialect::Mysql);
}

fn with_rollback_only_the_value_is_given_and_no_write_is_kept(kind: ConfigDialect) {
    let db = Database::open(kind);
    let work = || {
        (db.m.create_tag)(900)?;
        Ok((db.m.user)()?.2)
    };
    let options = TransactionOptions {
        rollback_only: true,
        ..TransactionOptions::default()
    };
    let given = Middleware::run(|| DBModel::transaction(work, options));
    assert_eq!(ok(given), [900]);
    assert!(db.tags().is_empty());
}

// @verifies FR-007-03
#[test]
fn with_rollback_only_the_value_is_given_and_no_write_is_kept_sqlite() {
    with_rollback_only_the_value_is_given_and_no_write_is_kept(ConfigDialect::Sqlite);
}

// @verifies FR-007-03
#[test]
fn with_rollback_only_the_value_is_given_and_no_write_is_kept_postgres() {
    with_rollback_only_the_value_is_given_and_no_write_is_kept(ConfigDialect::Postgres);
}

// @verifies FR-007-03
#[test]
fn with_rollback_only_the_value_is_given_and_no_write_is_kept_mysql() {
    with_rollback_only_the_value_is_given_and_no_write_is_kept(ConfigDialect::Mysql);
}

fn two_databases_have_connections_and_transactions_of_their_own(kind: ConfigDialect) {
    let db = Database::open(kind);
    let options = DBConfigOptions {
        connection: Some("other".into()),
        ..DBConfigOptions::default()
    };
    let other = DBModel::create_db_base(db.reader.clone(), options).unwrap();
    let insert = "INSERT INTO conf_tags (id, post_id, label) VALUES (?, 10, 'new')";
    let read = "SELECT id AS v FROM conf_tags WHERE id >= 900 ORDER BY id";
    let values = |rows: Vec<litedbmodel_runtime::Row>| -> Vec<String> {
        rows.iter().map(|r| text(r.get("v").unwrap())).collect()
    };
    let both = || {
        let mine = values(ok(DBModel::query(read, &[])));
        (mine, values(ok(other.query(read, &[]))))
    };
    let kept = || (vec!["900".to_string()], vec!["901".to_string()]);
    let write = |id: i64| DBModel::execute(insert, &[Value::Int(id)]).map(|_| ());
    let write_other = |id: i64| other.execute(insert, &[Value::Int(id)]).map(|_| ());
    let session = match kind {
        ConfigDialect::Sqlite => None,
        ConfigDialect::Postgres => Some("SELECT pg_backend_pid() AS v"),
        ConfigDialect::Mysql => Some("SELECT CONNECTION_ID() AS v"),
    };
    Middleware::run(|| {
        if let Some(sql) = session {
            let mine = values(ok(DBModel::query(sql, &[])));
            assert_ne!(mine, values(ok(other.query(sql, &[]))));
        }
        ok(transaction(|| write(900)));
        assert_eq!(both(), (kept().0, vec![]));
        ok(other.transaction(|| write_other(901), TransactionOptions::default()));
        assert_eq!(both(), kept());
        undone(|| write(902));
        assert_eq!(both(), kept());
        let undo = || Err::<(), _>(BehaviorError::new("UNDO", "undo".to_string()));
        let failed = other.transaction(
            || write_other(903).and_then(|()| undo()),
            TransactionOptions::default(),
        );
        assert_eq!(failed.unwrap_err().message, "undo");
        assert_eq!(both(), kept());
    });
    assert_eq!(db.tags(), ["900"]);
}

// @verifies FR-037-01, FR-037-03
#[test]
fn two_databases_have_connections_and_transactions_of_their_own_sqlite() {
    two_databases_have_connections_and_transactions_of_their_own(ConfigDialect::Sqlite);
}

// @verifies FR-037-01, FR-037-03
#[test]
fn two_databases_have_connections_and_transactions_of_their_own_postgres() {
    two_databases_have_connections_and_transactions_of_their_own(ConfigDialect::Postgres);
}

// @verifies FR-037-01, FR-037-03
#[test]
fn two_databases_have_connections_and_transactions_of_their_own_mysql() {
    two_databases_have_connections_and_transactions_of_their_own(ConfigDialect::Mysql);
}

fn another_connection_sees_the_rows_of_a_transaction_from_its_commit_on(kind: ConfigDialect) {
    let db = Database::open(kind);
    Middleware::run(|| {
        ok(transaction(|| {
            (db.m.create_tag)(900)?;
            assert_eq!((db.m.user)()?.2, [900]);
            assert!(db.tags().is_empty());
            Ok(())
        }));
        assert_eq!(db.tags(), ["900"]);
        assert_eq!(ok((db.m.user)()).2, [900]);
    });
}

// @verifies FR-007-01, FR-007-05, FR-007-06, FR-036-03
#[test]
fn another_connection_sees_the_rows_of_a_transaction_from_its_commit_on_sqlite() {
    another_connection_sees_the_rows_of_a_transaction_from_its_commit_on(ConfigDialect::Sqlite);
}

// @verifies FR-007-01, FR-007-05, FR-007-06, FR-036-03
#[test]
fn another_connection_sees_the_rows_of_a_transaction_from_its_commit_on_postgres() {
    another_connection_sees_the_rows_of_a_transaction_from_its_commit_on(ConfigDialect::Postgres);
}

// @verifies FR-007-01, FR-007-05, FR-007-06, FR-036-03
#[test]
fn another_connection_sees_the_rows_of_a_transaction_from_its_commit_on_mysql() {
    another_connection_sees_the_rows_of_a_transaction_from_its_commit_on(ConfigDialect::Mysql);
}

fn the_writes_of_an_inner_transaction_go_when_the_outer_one_fails(kind: ConfigDialect) {
    let db = Database::open(kind);
    let nested = || {
        (db.m.create_tag)(900)?;
        transaction(|| (db.m.create_tag)(901))
    };
    Middleware::run(|| {
        undone(nested);
        assert!(db.tags().is_empty());
        ok(transaction(nested));
        assert_eq!(db.tags(), ["900", "901"]);
    });
}

// @verifies FR-007-02, FR-007-04
#[test]
fn the_writes_of_an_inner_transaction_go_when_the_outer_one_fails_sqlite() {
    the_writes_of_an_inner_transaction_go_when_the_outer_one_fails(ConfigDialect::Sqlite);
}

// @verifies FR-007-02, FR-007-04
#[test]
fn the_writes_of_an_inner_transaction_go_when_the_outer_one_fails_postgres() {
    the_writes_of_an_inner_transaction_go_when_the_outer_one_fails(ConfigDialect::Postgres);
}

// @verifies FR-007-02, FR-007-04
#[test]
fn the_writes_of_an_inner_transaction_go_when_the_outer_one_fails_mysql() {
    the_writes_of_an_inner_transaction_go_when_the_outer_one_fails(ConfigDialect::Mysql);
}

fn once_the_writer_was_used_the_reads_of_the_request_go_to_it(kind: ConfigDialect) {
    let db = Database::open(kind);
    let options = DBConfigOptions {
        writer_config: Some(db.writer.clone()),
        ..DBConfigOptions::default()
    };
    DBModel::set_config(db.reader.clone(), options).unwrap();
    let read = || (db.m.user)().map(|(name, title, _)| [name, title]);
    let write = "UPDATE conf_posts SET status = 'live' WHERE id = 10";
    let uses: [(&str, &dyn Fn()); 3] = [
        ("a transaction", &|| {
            assert_eq!(ok(transaction(read)), ["writer"; 2])
        }),
        ("a read sent to the writer", &|| {
            assert_eq!(ok(ok(DBModel::with_writer(read))), ["writer"; 2])
        }),
        ("raw SQL that may write", &|| {
            assert_eq!(ok(DBModel::execute(write, &[])).row_count, Some(1))
        }),
    ];
    for (name, used) in uses {
        Middleware::run(|| {
            assert_eq!(ok(read()), ["reader"; 2], "before {name}");
            used();
            assert_eq!(ok(read()), ["writer"; 2], "after {name}");
        });
    }
}

// @verifies FR-018-01, FR-018-02, FR-036-01, FR-036-02, FR-036-05, FR-008-06
#[test]
fn once_the_writer_was_used_the_reads_of_the_request_go_to_it_sqlite() {
    once_the_writer_was_used_the_reads_of_the_request_go_to_it(ConfigDialect::Sqlite);
}

// @verifies FR-018-01, FR-018-02, FR-036-01, FR-036-02, FR-036-05, FR-008-06
#[test]
fn once_the_writer_was_used_the_reads_of_the_request_go_to_it_postgres() {
    once_the_writer_was_used_the_reads_of_the_request_go_to_it(ConfigDialect::Postgres);
}

// @verifies FR-018-01, FR-018-02, FR-036-01, FR-036-02, FR-036-05, FR-008-06
#[test]
fn once_the_writer_was_used_the_reads_of_the_request_go_to_it_mysql() {
    once_the_writer_was_used_the_reads_of_the_request_go_to_it(ConfigDialect::Mysql);
}

fn the_relations_the_transactions_and_the_raw_sql_of_a_request_use_one_connection(
    kind: ConfigDialect,
) {
    let db = Database::open(kind);
    let session = match kind {
        ConfigDialect::Postgres => "SELECT pg_backend_pid() AS s",
        _ => "SELECT CONNECTION_ID() AS s",
    };
    // A second connection would wait for the only one of the pool, and fail.
    let one = DBConfig {
        max: Some(1),
        timeout: Some(1),
        ..db.writer.clone()
    };
    DBModel::set_config(one, DBConfigOptions::default()).unwrap();
    let note = || {
        (db.m.user)()?;
        let rows = DBModel::query(session, &[])?;
        Ok::<_, BehaviorError>(text(rows[0].get("s").unwrap()))
    };
    Middleware::run(|| {
        let mut used = vec![ok(note())];
        used.push(ok(transaction(|| {
            let session = note()?;
            (db.m.create_tag)(900)?;
            Ok(session)
        })));
        used.push(ok(note()));
        assert_eq!(used, vec![used[0].clone(); 3]);
    });
}

// @verifies FR-005-01, FR-005-02
#[test]
fn the_relations_the_transactions_and_the_raw_sql_of_a_request_use_one_connection_postgres() {
    the_relations_the_transactions_and_the_raw_sql_of_a_request_use_one_connection(
        ConfigDialect::Postgres,
    );
}

// @verifies FR-005-01, FR-005-02
#[test]
fn the_relations_the_transactions_and_the_raw_sql_of_a_request_use_one_connection_mysql() {
    the_relations_the_transactions_and_the_raw_sql_of_a_request_use_one_connection(
        ConfigDialect::Mysql,
    );
}

fn a_deadlock_is_tried_the_times_that_are_set_and_its_failure_is_given(kind: ConfigDialect) {
    let db = Database::open(kind);
    // PostgreSQL raises the failure of a deadlock by a statement. MySQL has no such statement that can be prepared: there
    // another connection holds the row, and the wait for it fails.
    let (statements, said) = match kind {
        ConfigDialect::Postgres => (
            vec!["DO $$ BEGIN RAISE EXCEPTION 'again' USING ERRCODE = '40P01'; END $$"],
            "40P01",
        ),
        _ => (
            vec![
                "SET SESSION innodb_lock_wait_timeout = 1",
                "UPDATE conf_posts SET title = 'mine' WHERE id = 10",
            ],
            "1205",
        ),
    };
    let (held, is_held) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel::<()>();
    let config = db.writer.clone();
    let holder = std::thread::spawn(move || {
        let options = DBConfigOptions {
            connection: Some("holder".into()),
            ..DBConfigOptions::default()
        };
        let base = DBModel::create_db_base(config, options).unwrap();
        let hold = || {
            base.execute("UPDATE conf_posts SET title = 'held' WHERE id = 10", &[])?;
            held.send(()).unwrap();
            released.recv().unwrap();
            Ok(())
        };
        ok(base.transaction(hold, TransactionOptions::default()));
    });
    is_held.recv().unwrap();
    let tried = |options: TransactionOptions| {
        let at = Mutex::new(Vec::new());
        let work = || {
            at.lock().unwrap().push(Instant::now());
            for statement in &statements {
                DBModel::execute(statement, &[])?;
            }
            Ok(())
        };
        let failure = Middleware::run(|| DBModel::transaction(work, options)).unwrap_err();
        assert!(failure.message.contains(said), "{}", failure.message);
        at.into_inner().unwrap()
    };
    let at = tried(TransactionOptions {
        retry_limit: 3,
        retry_duration_ms: 40,
        ..TransactionOptions::default()
    });
    assert_eq!(at.len(), 3);
    assert!(at[1] - at[0] >= Duration::from_millis(40));
    assert!(at[2] - at[1] >= Duration::from_millis(80));
    let once = tried(TransactionOptions {
        retry_on_error: false,
        ..TransactionOptions::default()
    });
    assert_eq!(once.len(), 1);
    release.send(()).unwrap();
    holder.join().unwrap();
}

// @verifies FR-032-04, TX-10
#[test]
fn a_deadlock_is_tried_the_times_that_are_set_and_its_failure_is_given_postgres() {
    a_deadlock_is_tried_the_times_that_are_set_and_its_failure_is_given(ConfigDialect::Postgres);
}

// @verifies FR-032-04, TX-10
#[test]
fn a_deadlock_is_tried_the_times_that_are_set_and_its_failure_is_given_mysql() {
    a_deadlock_is_tried_the_times_that_are_set_and_its_failure_is_given(ConfigDialect::Mysql);
}

#[derive(Default)]
struct Log(Mutex<String>);

impl LogReceiver for Log {
    fn debug(&self, message: &str, args: &[&dyn std::fmt::Debug]) {
        self.0
            .lock()
            .unwrap()
            .push_str(&format!("{message} {args:?}\n"));
    }
    fn info(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
    fn warn(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
    fn error(&self, _: &str, _: &[&dyn std::fmt::Debug]) {}
}

fn the_statement_a_hook_and_the_logger_are_given_is_the_one_the_database_gets(kind: ConfigDialect) {
    let db = Database::open(kind);
    let got = match kind {
        ConfigDialect::Postgres => format!("SELECT query AS v FROM pg_stat_activity WHERE datname = '{WRITER}' AND pid <> pg_backend_pid()"),
        _ => format!(
            "SELECT p.sql_text AS v FROM performance_schema.prepared_statements_instances p JOIN performance_schema.threads t ON t.thread_id = p.owner_thread_id \
             WHERE t.processlist_db = '{WRITER}' AND t.processlist_id <> CONNECTION_ID()"
        ),
    };
    let log = Arc::new(Log::default());
    let options = DBConfigOptions {
        logger: Some(log.clone()),
        ..DBConfigOptions::default()
    };
    DBModel::set_config(db.writer.clone(), options).unwrap();
    let hooked = Arc::new(Mutex::new((String::new(), Vec::new())));
    let seen = hooked.clone();
    Middleware::run(|| {
        let hook = SqlHookFn(move |sql: &str, params: &[Value], next: &SqlNext| {
            *seen.lock().unwrap() = (sql.to_string(), params.to_vec());
            next(sql, params)
        });
        use_middleware(&create_middleware(Some(hook), None::<fn()>));
        // A list is one param, and on MySQL one for each value.
        let of_list = if kind == ConfigDialect::Mysql { 2 } else { 1 };
        for (call, count) in [(db.m.posts, 1), (db.m.posts_by_ids, of_list)] {
            log.0.lock().unwrap().clear();
            ok(call());
            let logged = log.0.lock().unwrap().clone();
            let (sql, params) = hooked.lock().unwrap().clone();
            assert_eq!(params.len(), count);
            assert!(db.see(&got).contains(&sql), "{sql}");
            let line = format!("SQL: {sql} {params:?}\n");
            assert!(logged.contains(&line), "{logged}");
        }
    });
}

// @verifies FR-022-03
#[test]
fn the_statement_a_hook_and_the_logger_are_given_is_the_one_the_database_gets_postgres() {
    the_statement_a_hook_and_the_logger_are_given_is_the_one_the_database_gets(
        ConfigDialect::Postgres,
    );
}

// @verifies FR-022-03
#[test]
fn the_statement_a_hook_and_the_logger_are_given_is_the_one_the_database_gets_mysql() {
    the_statement_a_hook_and_the_logger_are_given_is_the_one_the_database_gets(
        ConfigDialect::Mysql,
    );
}

fn sql_written_by_hand_runs_as_a_part_of_the_transaction_it_is_in(kind: ConfigDialect) {
    let db = Database::open(kind);
    let add = |id: i64| {
        let sql = "INSERT INTO conf_tags (id, post_id, label) VALUES (?, ?, ?)";
        let label = Value::Str("new".into());
        let done = DBModel::execute(sql, &[Value::Int(id), Value::Int(10), label])?;
        assert_eq!((done.rows.len(), done.row_count), (0, Some(1)));
        Ok::<_, BehaviorError>(())
    };
    let count = "SELECT COUNT(*) AS n FROM conf_tags WHERE id >= ?";
    let counted = |rows: &[litedbmodel_runtime::Row]| -> Vec<Option<i64>> {
        let ns = rows.iter().map(|r| i64::from_column(r.get("n").unwrap()));
        ns.collect()
    };
    let work = || {
        add(900)?;
        let rows = DBModel::query(count, &[Value::Int(900)])?;
        assert_eq!(counted(&rows), [Some(1)]);
        assert!(db.tags().is_empty());
        Ok(())
    };
    Middleware::run(|| {
        undone(work);
        assert!(db.tags().is_empty());
        ok(transaction(work));
        assert_eq!(db.tags(), ["900"]);
        ok(add(901));
        let read = ok(DBModel::execute(count, &[Value::Int(900)]));
        assert_eq!(
            (counted(&read.rows), read.row_count),
            (vec![Some(2)], Some(1))
        );
        assert_eq!(db.tags(), ["900", "901"]);
    });
}

// @verifies RAW-1-01, RAW-2-01, FR-008-05, FR-022-01, TX-9-1
#[test]
fn sql_written_by_hand_runs_as_a_part_of_the_transaction_it_is_in_sqlite() {
    sql_written_by_hand_runs_as_a_part_of_the_transaction_it_is_in(ConfigDialect::Sqlite);
}

// @verifies RAW-1-01, RAW-2-01, FR-008-05, FR-022-01, TX-9-1
#[test]
fn sql_written_by_hand_runs_as_a_part_of_the_transaction_it_is_in_postgres() {
    sql_written_by_hand_runs_as_a_part_of_the_transaction_it_is_in(ConfigDialect::Postgres);
}

// @verifies RAW-1-01, RAW-2-01, FR-008-05, FR-022-01, TX-9-1
#[test]
fn sql_written_by_hand_runs_as_a_part_of_the_transaction_it_is_in_mysql() {
    sql_written_by_hand_runs_as_a_part_of_the_transaction_it_is_in(ConfigDialect::Mysql);
}

fn sql_outside_a_request_is_an_error_and_a_transaction_is_a_request_of_its_own(
    kind: ConfigDialect,
) {
    let db = Database::open(kind);
    let refused = |e: BehaviorError| {
        let cause = e.cause.expect(&e.message);
        assert!(
            format!("{cause:?}").contains("sql_outside_scope"),
            "{cause:?}"
        );
    };
    refused(
        DBModel::execute("SELECT 1 AS one", &[])
            .map(|_| ())
            .unwrap_err(),
    );
    refused((db.m.user)().unwrap_err());
    ok(transaction(|| (db.m.create_tag)(900)));
    assert_eq!(ok(ok(DBModel::with_writer(|| (db.m.user)()))).2, [900]);
    assert_eq!(db.tags(), ["900"]);
}

// @verifies FR-006-02
#[test]
fn sql_outside_a_request_is_an_error_and_a_transaction_is_a_request_of_its_own_sqlite() {
    sql_outside_a_request_is_an_error_and_a_transaction_is_a_request_of_its_own(
        ConfigDialect::Sqlite,
    );
}

// @verifies FR-006-02
#[test]
fn sql_outside_a_request_is_an_error_and_a_transaction_is_a_request_of_its_own_postgres() {
    sql_outside_a_request_is_an_error_and_a_transaction_is_a_request_of_its_own(
        ConfigDialect::Postgres,
    );
}

// @verifies FR-006-02
#[test]
fn sql_outside_a_request_is_an_error_and_a_transaction_is_a_request_of_its_own_mysql() {
    sql_outside_a_request_is_an_error_and_a_transaction_is_a_request_of_its_own(
        ConfigDialect::Mysql,
    );
}

fn a_row_read_again_is_as_it_is_now(kind: ConfigDialect) {
    let db = Database::open(kind);
    Middleware::run(|| {
        for name in ["writer", "changed"] {
            db.see(&format!(
                "UPDATE conf_users SET name = '{name}' WHERE id = 1"
            ));
            assert_eq!(ok((db.m.user)()).0, name);
        }
        db.see("DELETE FROM conf_users WHERE id = 1");
        assert!(!ok((db.m.is_user)()));
    });
}

// @verifies FR-043-03, FR-043-05
#[test]
fn a_row_read_again_is_as_it_is_now_sqlite() {
    a_row_read_again_is_as_it_is_now(ConfigDialect::Sqlite);
}

// @verifies FR-043-03, FR-043-05
#[test]
fn a_row_read_again_is_as_it_is_now_postgres() {
    a_row_read_again_is_as_it_is_now(ConfigDialect::Postgres);
}

// @verifies FR-043-03, FR-043-05
#[test]
fn a_row_read_again_is_as_it_is_now_mysql() {
    a_row_read_again_is_as_it_is_now(ConfigDialect::Mysql);
}

fn a_relation_is_as_it_is_now_when_it_is_read_again(kind: ConfigDialect) {
    let db = Database::open(kind);
    let add = || {
        db.see("INSERT INTO conf_tags (id, post_id, label) VALUES (900, 10, 'new')");
    };
    let read = ok(Middleware::run(|| (db.m.reread)(&add)));
    assert_eq!(read, [vec![], vec![], vec![900]]);
}

// @verifies FR-043-04
#[test]
fn a_relation_is_as_it_is_now_when_it_is_read_again_sqlite() {
    a_relation_is_as_it_is_now_when_it_is_read_again(ConfigDialect::Sqlite);
}

// @verifies FR-043-04
#[test]
fn a_relation_is_as_it_is_now_when_it_is_read_again_postgres() {
    a_relation_is_as_it_is_now_when_it_is_read_again(ConfigDialect::Postgres);
}

// @verifies FR-043-04
#[test]
fn a_relation_is_as_it_is_now_when_it_is_read_again_mysql() {
    a_relation_is_as_it_is_now_when_it_is_read_again(ConfigDialect::Mysql);
}

fn two_requests_at_the_same_time_are_apart(kind: ConfigDialect) {
    let db = Database::open(kind);
    let m = db.m;
    let tags = move || (m.user)().map(|u| u.2);
    let name = move || (m.user)().map(|u| u.0);
    Middleware::run(|| {
        ok(transaction(|| {
            (m.create_tag)(900)?;
            assert!(other_request(tags)?.is_empty());
            Ok(())
        }))
    });
    assert_eq!(ok(other_request(tags)), [900]);
    let options = DBConfigOptions {
        writer_config: Some(db.writer.clone()),
        ..DBConfigOptions::default()
    };
    DBModel::set_config(db.reader.clone(), options).unwrap();
    Middleware::run(|| {
        assert_eq!(ok(transaction(|| other_request(name))), "reader");
        assert_eq!(ok(other_request(name)), "reader");
        assert_eq!(ok(name()), "writer");
    });
}

// @verifies FR-006-03, FR-018-03
#[test]
fn two_requests_at_the_same_time_are_apart_sqlite() {
    two_requests_at_the_same_time_are_apart(ConfigDialect::Sqlite);
}

// @verifies FR-006-03, FR-018-03
#[test]
fn two_requests_at_the_same_time_are_apart_postgres() {
    two_requests_at_the_same_time_are_apart(ConfigDialect::Postgres);
}

// @verifies FR-006-03, FR-018-03
#[test]
fn two_requests_at_the_same_time_are_apart_mysql() {
    two_requests_at_the_same_time_are_apart(ConfigDialect::Mysql);
}

/// The statement that gives the session of a request, and the one that ends the session `id` from another connection.
fn session_of(kind: ConfigDialect) -> (&'static str, fn(&str) -> String) {
    match kind {
        ConfigDialect::Postgres => ("SELECT pg_backend_pid() AS s", |id| {
            format!("SELECT pg_terminate_backend({id}, 5000)::text AS v")
        }),
        _ => ("SELECT CONNECTION_ID() AS s", |id| format!("KILL {id}")),
    }
}

fn session(ask: &str) -> String {
    text(ok(DBModel::execute(ask, &[])).rows[0].get("s").unwrap())
}

fn a_write_whose_connection_is_lost_is_not_sent_again(kind: ConfigDialect) {
    let db = Database::open(kind);
    let (ask, end) = session_of(kind);
    let sleep = match kind {
        ConfigDialect::Postgres => "pg_sleep(1)",
        _ => "(SELECT SLEEP(1)) AS s",
    };
    let write =
        format!("INSERT INTO conf_tags (id, post_id, label) SELECT 900, 10, 'w' FROM {sleep}");
    let failed = Middleware::run(|| {
        let (writer, end) = (db.writer.clone(), end(&session(ask)));
        let other = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            apart(&writer, vec![end]);
        });
        let failed = DBModel::execute(&write, &[]).is_err();
        other.join().unwrap();
        failed
    });
    assert!(failed);
    assert!(db.tags().is_empty()); // sent again, it would have been saved
}

// @verifies FR-032-01
#[test]
fn a_write_whose_connection_is_lost_is_not_sent_again_postgres() {
    a_write_whose_connection_is_lost_is_not_sent_again(ConfigDialect::Postgres);
}

// @verifies FR-032-01
#[test]
fn a_write_whose_connection_is_lost_is_not_sent_again_mysql() {
    a_write_whose_connection_is_lost_is_not_sent_again(ConfigDialect::Mysql);
}

fn a_connection_lost_at_the_commit_is_not_tried_again(kind: ConfigDialect) {
    let db = Database::open(kind);
    let (ask, end) = session_of(kind);
    let (runs, id) = (Mutex::new(0), Arc::new(Mutex::new(String::new())));
    let (writer, taken) = (db.writer.clone(), id.clone());
    let options = TransactionOptions {
        retry_duration_ms: 1,
        ..TransactionOptions::default()
    };
    let failed = Middleware::run(|| {
        let hook = SqlHookFn(move |sql: &str, params: &[Value], next: &SqlNext| {
            if sql == "COMMIT" {
                apart(&writer, vec![end(&taken.lock().unwrap())]);
            }
            next(sql, params)
        });
        use_middleware(&create_middleware(Some(hook), None::<fn()>));
        let work = || {
            *runs.lock().unwrap() += 1;
            *id.lock().unwrap() = session(ask);
            (db.m.create_tag)(900)
        };
        DBModel::transaction(work, options).is_err()
    });
    assert!(failed);
    assert_eq!(runs.into_inner().unwrap(), 1);
    assert!(db.tags().is_empty());
}

// @verifies FR-032-03
#[test]
fn a_connection_lost_at_the_commit_is_not_tried_again_postgres() {
    a_connection_lost_at_the_commit_is_not_tried_again(ConfigDialect::Postgres);
}

// @verifies FR-032-03
#[test]
fn a_connection_lost_at_the_commit_is_not_tried_again_mysql() {
    a_connection_lost_at_the_commit_is_not_tried_again(ConfigDialect::Mysql);
}

fn a_write_and_the_reads_of_what_it_wrote_go_to_the_writer(kind: ConfigDialect) {
    let db = Database::open(kind);
    let options = DBConfigOptions {
        writer_config: Some(db.writer.clone()),
        ..DBConfigOptions::default()
    };
    DBModel::set_config(db.reader.clone(), options).unwrap();
    let write = || {
        (db.m.create_tag)(900)?;
        let (name, title, tags) = (db.m.user)()?;
        assert_eq!(
            (name.as_str(), title.as_str(), tags),
            ("writer", "writer", vec![900])
        );
        Ok(())
    };
    Middleware::run(|| {
        undone(write);
        assert!(db.tags().is_empty());
        ok(transaction(write));
    });
    assert_eq!(db.tags(), ["900"]);
}

// @verifies FR-008-01
#[test]
fn a_write_and_the_reads_of_what_it_wrote_go_to_the_writer_sqlite() {
    a_write_and_the_reads_of_what_it_wrote_go_to_the_writer(ConfigDialect::Sqlite);
}

// @verifies FR-008-01
#[test]
fn a_write_and_the_reads_of_what_it_wrote_go_to_the_writer_postgres() {
    a_write_and_the_reads_of_what_it_wrote_go_to_the_writer(ConfigDialect::Postgres);
}

// @verifies FR-008-01
#[test]
fn a_write_and_the_reads_of_what_it_wrote_go_to_the_writer_mysql() {
    a_write_and_the_reads_of_what_it_wrote_go_to_the_writer(ConfigDialect::Mysql);
}

fn a_duplicate_key_is_not_tried_again(kind: ConfigDialect) {
    let db = Database::open(kind);
    let tries = Mutex::new(0);
    let again = "INSERT INTO conf_tags (id, post_id, label) VALUES (900, 10, 'again')";
    let work = || {
        *tries.lock().unwrap() += 1;
        (db.m.create_tag)(900)?;
        DBModel::execute(again, &[]).map(|_| ())
    };
    let failure = Middleware::run(|| transaction(work)).unwrap_err();
    assert_eq!(tries.into_inner().unwrap(), 1, "{}", failure.message);
    assert!(db.tags().is_empty());
}

// @verifies FR-032-05
#[test]
fn a_duplicate_key_is_not_tried_again_sqlite() {
    a_duplicate_key_is_not_tried_again(ConfigDialect::Sqlite);
}

// @verifies FR-032-05
#[test]
fn a_duplicate_key_is_not_tried_again_postgres() {
    a_duplicate_key_is_not_tried_again(ConfigDialect::Postgres);
}

// @verifies FR-032-05
#[test]
fn a_duplicate_key_is_not_tried_again_mysql() {
    a_duplicate_key_is_not_tried_again(ConfigDialect::Mysql);
}

fn a_request_takes_the_connections_it_uses_and_gives_them_back(kind: ConfigDialect) {
    let db = Database::open(kind);
    // With one connection to each database, a request that took one that is not given back fails after a second.
    let one = |config: &DBConfig| DBConfig {
        max: Some(1),
        timeout: Some(1),
        ..config.clone()
    };
    let options = DBConfigOptions {
        writer_config: Some(one(&db.writer)),
        ..DBConfigOptions::default()
    };
    DBModel::set_config(one(&db.reader), options).unwrap();
    let m = db.m;
    let read = move || (m.user)().map(|u| u.0);
    let write = move || transaction(read);
    let uses: [(&Read, &str); 2] = [(&read, "reader"), (&write, "writer")];
    for (used, name) in uses {
        let failed = Middleware::run(|| {
            ok(used());
            Err::<(), _>("failed")
        });
        assert_eq!(failed, Err("failed"));
        assert_eq!(ok(other_request(used)), name);
        let ended = std::thread::scope(|s| {
            let stop = || Middleware::run(|| ok(used()).parse::<i64>().expect("the end"));
            s.spawn(stop).join()
        });
        assert!(ended.is_err());
        assert_eq!(ok(other_request(used)), name);
    }
    // The writer is taken by the first request, and the other one does not use it.
    let during = Middleware::run(|| transaction(|| other_request(read)));
    assert_eq!(ok(during), "reader");
}

// @verifies FR-005-03, FR-005-05
#[test]
fn a_request_takes_the_connections_it_uses_and_gives_them_back_sqlite() {
    a_request_takes_the_connections_it_uses_and_gives_them_back(ConfigDialect::Sqlite);
}

// A temporary table is of the connection that made it, and hides the table of its name.
// @verifies FR-005-01, FR-005-02
#[test]
fn the_relations_the_transactions_and_the_raw_sql_use_one_connection_sqlite() {
    let db = Database::open(ConfigDialect::Sqlite);
    let m = db.m;
    let read = || {
        let raw = DBModel::query("SELECT id FROM conf_tags", &[])?;
        Ok(((m.user)()?.2, raw[0].get::<i64>("id").unwrap()))
    };
    let seen = Middleware::run(|| {
        let shadow =
            "CREATE TEMP TABLE conf_tags AS SELECT 950 AS id, 10 AS post_id, 'temp' AS label";
        ok(DBModel::execute(shadow, &[]));
        [ok(read()), ok(transaction(read))]
    });
    assert_eq!(seen, [(vec![950], 950), (vec![950], 950)]);
    assert!(db.tags().is_empty());
}

// @verifies FR-005-03, FR-005-05
#[test]
fn a_request_takes_the_connections_it_uses_and_gives_them_back_postgres() {
    a_request_takes_the_connections_it_uses_and_gives_them_back(ConfigDialect::Postgres);
}

// @verifies FR-005-03, FR-005-05
#[test]
fn a_request_takes_the_connections_it_uses_and_gives_them_back_mysql() {
    a_request_takes_the_connections_it_uses_and_gives_them_back(ConfigDialect::Mysql);
}

fn the_reads_go_on_while_columns_are_added_and_dropped(kind: ConfigDialect) {
    let db = Database::open(kind);
    let one = DBConfig {
        max: Some(1),
        ..db.writer.clone()
    };
    DBModel::set_config(one, DBConfigOptions::default()).unwrap();
    let read = || {
        let rows = DBModel::query("SELECT * FROM conf_users WHERE id = ?", &[Value::Int(1)])?;
        Ok::<_, BehaviorError>((
            text(rows[0].get("name").unwrap()),
            rows[0].get("extra").ok(),
        ))
    };
    let had = |column: Option<Value>| ("writer".to_string(), column);
    for in_transaction in [false, true] {
        Middleware::run(|| {
            assert_eq!(ok(read()), had(None));
            assert_eq!(ok(read()), had(None));
            for (change, column) in [
                ("ADD COLUMN extra INT", Some(Value::Null)),
                ("DROP COLUMN extra", None),
            ] {
                db.see(&format!("ALTER TABLE conf_users {change}"));
                for _ in 0..3 {
                    let got = if in_transaction {
                        transaction(read)
                    } else {
                        read()
                    };
                    assert_eq!(ok(got), had(column.clone()));
                }
            }
        });
    }
}

// @verifies SQL-4, PERF-1-1
#[test]
fn the_reads_go_on_while_columns_are_added_and_dropped_sqlite() {
    the_reads_go_on_while_columns_are_added_and_dropped(ConfigDialect::Sqlite);
}

// @verifies SQL-4, PERF-1-1
#[test]
fn the_reads_go_on_while_columns_are_added_and_dropped_postgres() {
    the_reads_go_on_while_columns_are_added_and_dropped(ConfigDialect::Postgres);
}

// @verifies SQL-4, PERF-1-1
#[test]
fn the_reads_go_on_while_columns_are_added_and_dropped_mysql() {
    the_reads_go_on_while_columns_are_added_and_dropped(ConfigDialect::Mysql);
}

// @verifies SQL-4, PERF-1-1
#[test]
fn a_statement_takes_the_values_of_the_type_its_column_has_now_postgres() {
    let db = Database::open(ConfigDialect::Postgres);
    let one = DBConfig {
        max: Some(1),
        ..db.writer.clone()
    };
    DBModel::set_config(one, DBConfigOptions::default()).unwrap();
    let large = 1i64 << 40;
    for (i, columns) in ["*", "id, n"].into_iter().enumerate() {
        for in_transaction in [false, true] {
            let table = format!("widened_{i}_{in_transaction}");
            db.see(&format!("CREATE TABLE {table} (id INT, n INT)"));
            let sql = format!("SELECT {columns} FROM {table} WHERE n = ?");
            let read = |n: i64| {
                let read = || Ok::<_, BehaviorError>(DBModel::query(&sql, &[Value::Int(n)])?.len());
                if in_transaction {
                    transaction(read)
                } else {
                    read()
                }
            };
            Middleware::run(|| {
                assert_eq!((ok(read(1)), ok(read(1))), (0, 0));
                db.see(&format!("ALTER TABLE {table} ALTER COLUMN n TYPE BIGINT"));
                db.see(&format!("INSERT INTO {table} VALUES (1, {large})"));
                assert_eq!((ok(read(large)), ok(read(large))), (1, 1), "{sql}");
            });
        }
    }
}

/// The generated code reads a column by its name in the result it is given, wherever the table has it by then.
fn a_value_stays_in_its_column_when_the_columns_move(kind: ConfigDialect) {
    use litedbmodel_runtime::generated::{query, Field, Param, Reader};
    const LABEL: &[Field] = &[Field {
        name: "label",
        kind: "string",
        nullable: true,
        optional: false,
        children: &[],
    }];
    let db = Database::open(kind);
    db.see("CREATE TABLE moved (id INT, a VARCHAR(9), label VARCHAR(9), z VARCHAR(9))");
    db.see("INSERT INTO moved VALUES (1, 'A', 'LABEL', 'Z')");
    let labels = || {
        let read = |r: &Reader<'_>| Ok(r.text(0).ok());
        let sql = "SELECT * FROM moved WHERE id = ?";
        query(
            sql,
            vec![Param::from(1i64)],
            "",
            "",
            0,
            0,
            None,
            LABEL,
            read,
        )
    };
    let mut changes = vec!["DROP COLUMN a", "ADD COLUMN b VARCHAR(9) DEFAULT 'B'"];
    if kind == ConfigDialect::Mysql {
        changes.push("ADD COLUMN f VARCHAR(9) DEFAULT 'F' FIRST");
    }
    Middleware::run(|| {
        assert_eq!(ok(labels()), [Some("LABEL".to_string())]);
        for change in changes {
            db.see(&format!("ALTER TABLE moved {change}"));
            for _ in 0..2 {
                assert_eq!(ok(labels()), [Some("LABEL".to_string())], "{change}");
            }
        }
    });
}

// @verifies SQL-4, GEN-14-04
#[test]
fn a_value_stays_in_its_column_when_the_columns_move_sqlite() {
    a_value_stays_in_its_column_when_the_columns_move(ConfigDialect::Sqlite);
}

// @verifies SQL-4, GEN-14-04
#[test]
fn a_value_stays_in_its_column_when_the_columns_move_postgres() {
    a_value_stays_in_its_column_when_the_columns_move(ConfigDialect::Postgres);
}

// @verifies SQL-4, GEN-14-04
#[test]
fn a_value_stays_in_its_column_when_the_columns_move_mysql() {
    a_value_stays_in_its_column_when_the_columns_move(ConfigDialect::Mysql);
}

// @verifies TX-8, SQL-4
#[test]
fn a_procedure_that_saved_a_part_and_failed_is_not_called_again_postgres() {
    let db = Database::open(ConfigDialect::Postgres);
    db.see("CREATE PROCEDURE own_p() LANGUAGE plpgsql AS $$ BEGIN INSERT INTO conf_tags (id, post_id, label) SELECT COALESCE(MAX(id), 899) + 1, 10, 'p' FROM conf_tags WHERE id >= 900; COMMIT; PERFORM * FROM no_such_table; END $$");
    Middleware::run(|| {
        for _ in 0..3 {
            assert!(DBModel::execute("CALL own_p()", &[]).is_err());
        }
    });
    assert_eq!(db.tags(), ["900", "901", "902"]);
}

/// The databases of `kind`, a reader and a writer.
fn open_with_writer(kind: ConfigDialect) -> Database {
    let db = Database::open(kind);
    let options = DBConfigOptions {
        writer_config: Some(db.writer.clone()),
        ..DBConfigOptions::default()
    };
    DBModel::set_config(db.reader.clone(), options).unwrap();
    db
}

fn raw_sql_reaches_the_reader_when_it_has_the_form_of_a_read_and_the_writer_when_it_may_write(
    kind: ConfigDialect,
) {
    let _db = open_with_writer(kind);
    let from = "FROM conf_users WHERE id = 1";
    let reads = vec![
        format!("SELECT name AS n {from}"),
        format!("SELECT LOWER(name) AS n {from}"),
        format!("WITH u AS (SELECT name {from}) SELECT name AS n FROM u"),
    ];
    let mut writes = vec![];
    if kind != ConfigDialect::Sqlite {
        writes.push(format!("SELECT name AS n {from} FOR UPDATE"));
        writes.push(format!("SELECT name AS n {from} FOR SHARE"));
    }
    writes.push(format!("DELETE {from} RETURNING name AS n"));
    for (word, sent) in [("reader", reads), ("writer", writes)] {
        for sql in sent {
            let rows = Middleware::run(|| ok(DBModel::query(&sql, &[])));
            let names: Vec<String> = rows.iter().map(|row| row.get("n").unwrap()).collect();
            assert_eq!(names, [word], "{kind:?}: {sql}");
        }
    }
}

fn a_select_with_into_reaches_the_writer(kind: ConfigDialect) {
    let _db = open_with_writer(kind);
    let (into, kept) = match kind {
        ConfigDialect::Postgres => (
            "SELECT name AS n INTO TEMP own_into FROM conf_users WHERE id = 1",
            "SELECT n FROM own_into",
        ),
        _ => (
            "SELECT name INTO @own_into FROM conf_users WHERE id = 1",
            "SELECT @own_into AS n",
        ),
    };
    let rows = Middleware::run(|| {
        ok(DBModel::execute(into, &[]));
        ok(DBModel::query(kept, &[]))
    });
    assert_eq!(rows[0].get::<String>("n").unwrap(), "writer", "{kind:?}");
}

// @verifies FR-036-04
#[test]
fn raw_sql_reaches_the_reader_when_it_has_the_form_of_a_read_and_the_writer_when_it_may_write_sqlite(
) {
    raw_sql_reaches_the_reader_when_it_has_the_form_of_a_read_and_the_writer_when_it_may_write(
        ConfigDialect::Sqlite,
    );
}

// @verifies FR-036-04
#[test]
fn raw_sql_reaches_the_reader_when_it_has_the_form_of_a_read_and_the_writer_when_it_may_write_postgres(
) {
    raw_sql_reaches_the_reader_when_it_has_the_form_of_a_read_and_the_writer_when_it_may_write(
        ConfigDialect::Postgres,
    );
}

// @verifies FR-036-04
#[test]
fn raw_sql_reaches_the_reader_when_it_has_the_form_of_a_read_and_the_writer_when_it_may_write_mysql(
) {
    raw_sql_reaches_the_reader_when_it_has_the_form_of_a_read_and_the_writer_when_it_may_write(
        ConfigDialect::Mysql,
    );
}

// @verifies FR-036-04
#[test]
fn a_select_with_into_reaches_the_writer_postgres() {
    a_select_with_into_reaches_the_writer(ConfigDialect::Postgres);
}

// @verifies FR-036-04
#[test]
fn a_select_with_into_reaches_the_writer_mysql() {
    a_select_with_into_reaches_the_writer(ConfigDialect::Mysql);
}

fn a_row_read_with_for_update_is_locked_until_the_transaction_ends(kind: ConfigDialect) {
    a_row_is_locked_until_the_transaction_ends(kind, |m| (m.lock_post)());
    a_row_is_locked_until_the_transaction_ends(kind, |m| (m.lock_post_by_id)());
}

fn a_row_is_locked_until_the_transaction_ends(kind: ConfigDialect, read: fn(&Module) -> Done) {
    let db = Database::open(kind);
    let rename = |id: i64| {
        let writer = db.writer.clone();
        let write = format!("UPDATE conf_posts SET title = 'other' WHERE id = {id}");
        std::thread::spawn(move || {
            apart(&writer, vec![write]);
        })
    };
    let waiting = ok(Middleware::run(|| {
        transaction(|| {
            read(&db.m)?;
            let waiting = rename(10);
            if kind != ConfigDialect::Sqlite {
                // which locks the writes to every row
                rename(12).join().unwrap(); // a row that was not read
            }
            std::thread::sleep(Duration::from_millis(300));
            assert!(
                !waiting.is_finished(),
                "another connection wrote the row before the transaction ended"
            );
            Ok(waiting)
        })
    }));
    waiting.join().unwrap();
    assert_eq!(
        db.see("SELECT title AS v FROM conf_posts WHERE id = 10"),
        ["other"]
    );
}

// @verifies FR-043-01, CRUD-9-01
#[test]
fn a_row_read_with_for_update_is_locked_until_the_transaction_ends_sqlite() {
    a_row_read_with_for_update_is_locked_until_the_transaction_ends(ConfigDialect::Sqlite);
}

// @verifies FR-043-01, CRUD-9-01, TX-14
#[test]
fn a_lock_is_refused_at_once_in_a_transaction_that_has_read_sqlite() {
    let db = Database::open(ConfigDialect::Sqlite);
    let outside = |statement: &str| {
        apart(
            &db.writer,
            vec![statement.to_string(), "SELECT 1 AS v".to_string()],
        )
    };
    outside("PRAGMA journal_mode = WAL");
    let failure = Middleware::run(|| {
        transaction(|| {
            (db.m.posts)()?;
            outside("UPDATE conf_posts SET title = 'other' WHERE id = 10");
            (db.m.lock_post)()
        })
    })
    .unwrap_err();
    assert_eq!(failure.sql_failure().unwrap().kind, "retryable");
}

// @verifies FR-043-01, CRUD-9-01
#[test]
fn a_row_read_with_for_update_is_locked_until_the_transaction_ends_postgres() {
    a_row_read_with_for_update_is_locked_until_the_transaction_ends(ConfigDialect::Postgres);
}

// @verifies FR-043-01, CRUD-9-01
#[test]
fn a_row_read_with_for_update_is_locked_until_the_transaction_ends_mysql() {
    a_row_read_with_for_update_is_locked_until_the_transaction_ends(ConfigDialect::Mysql);
}

fn a_row_read_with_for_share_is_shared_with_another_read(kind: ConfigDialect) {
    let db = Database::open(kind);
    let writer = db.writer.clone();
    let (shared, read) = std::sync::mpsc::channel();
    let waiting = ok(Middleware::run(|| {
        transaction(|| {
            (db.m.share_post)()?;
            let (writer, shared) = (writer.clone(), shared.clone());
            let waiting = std::thread::spawn(move || {
                apart(
                    &writer,
                    vec!["SELECT id AS v FROM conf_posts WHERE id = 10 FOR SHARE".to_string()],
                );
                shared.send(()).unwrap();
                apart(
                    &writer,
                    vec!["UPDATE conf_posts SET title = 'other' WHERE id = 10".to_string()],
                );
            });
            read.recv_timeout(Duration::from_secs(10))
                .expect("another shared lock waited");
            std::thread::sleep(Duration::from_millis(300));
            assert!(
                !waiting.is_finished(),
                "another connection wrote the row before the transaction ended"
            );
            Ok(waiting)
        })
    }));
    waiting.join().unwrap();
    assert_eq!(
        db.see("SELECT title AS v FROM conf_posts WHERE id = 10"),
        ["other"]
    );
}

// @verifies FR-043-01, CRUD-9-02
#[test]
fn a_row_read_with_for_share_is_shared_with_another_read_postgres() {
    a_row_read_with_for_share_is_shared_with_another_read(ConfigDialect::Postgres);
}

// @verifies FR-043-01, CRUD-9-02
#[test]
fn a_row_read_with_for_share_is_shared_with_another_read_mysql() {
    a_row_read_with_for_share_is_shared_with_another_read(ConfigDialect::Mysql);
}

// @verifies SQL-1-2
#[test]
fn the_values_of_numbered_placeholders_go_by_their_numbers_postgres() {
    let _db = Database::open(ConfigDialect::Postgres);
    ok(Middleware::run(|| {
        let swapped = ok(DBModel::query(
            "SELECT $2::int AS a, $1::int AS b",
            &[Value::Int(1), Value::Int(2)],
        ));
        let row = &swapped[0];
        assert_eq!(
            [text(row.get("a").unwrap()), text(row.get("b").unwrap())],
            ["2", "1"]
        );
        let twice = ok(DBModel::query(
            "SELECT $2::int - $1::int AS d, $1::int + $1::int AS s",
            &[Value::Int(1), Value::Int(5)],
        ));
        let row = &twice[0];
        assert_eq!(
            [text(row.get("d").unwrap()), text(row.get("s").unwrap())],
            ["4", "2"]
        );
        Ok(())
    }));
}

// @verifies SEC-2
#[test]
fn a_failure_has_the_statement_and_none_of_its_values_mysql() {
    let _db = Database::open(ConfigDialect::Mysql);
    let failure = Middleware::run(|| {
        DBModel::query(
            "SELECT nope_column FROM conf_tags WHERE label = ?",
            &[Value::Str("a-secret-value".to_string())],
        )
    })
    .unwrap_err();
    let text = format!("{failure:?} {failure}");
    assert!(text.contains("Unknown column 'nope_column'"), "{text}");
    assert!(
        text.contains("WHERE label = ?") && !text.contains("a-secret-value"),
        "{text}"
    );
}

fn a_function_that_saved_its_writes_itself_is_not_run_again(kind: ConfigDialect) {
    let mut saves = vec!["COMMIT", "-- app\nCOMMIT /* go to end */"];
    if kind == ConfigDialect::Mysql {
        saves.push("CREATE TABLE own_t (id INT)");
        saves.push("CREATE TABLE conf_tags (id INT)"); // it is there already
    }
    for statement in saves {
        let db = Database::open(kind);
        let runs = Mutex::new(0);
        let deadlock = || {
            let mut failure = BehaviorError::new("DEADLOCK", "deadlock detected".to_string());
            failure.cause = Some(Arc::new(SqlFailure {
                wrapped: None,
                kind: "driver_error".into(),
                policy: "fail".into(),
                sqlite_code: None,
                message: "deadlock detected".into(),
            }));
            failure
        };
        let work = || {
            *runs.lock().unwrap() += 1;
            (db.m.create_tag)(900)?;
            let _ = DBModel::execute(statement, &[]);
            Err::<(), _>(deadlock())
        };
        let options = TransactionOptions {
            retry_duration_ms: 1,
            ..TransactionOptions::default()
        };
        let failure = Middleware::run(|| DBModel::transaction(work, options)).unwrap_err();
        assert_eq!(failure.code, "DEADLOCK");
        assert_eq!(
            (*runs.lock().unwrap(), db.tags()),
            (1, vec!["900".to_string()])
        );
    }
}

// @verifies TX-10-4, TX-1, TX-10
#[test]
fn a_function_that_saved_its_writes_itself_is_not_run_again_sqlite() {
    a_function_that_saved_its_writes_itself_is_not_run_again(ConfigDialect::Sqlite);
}

// @verifies TX-10-4, TX-1, TX-10
#[test]
fn a_function_that_saved_its_writes_itself_is_not_run_again_postgres() {
    a_function_that_saved_its_writes_itself_is_not_run_again(ConfigDialect::Postgres);
}

// @verifies TX-10-4, TX-1, TX-10
#[test]
fn a_function_that_saved_its_writes_itself_is_not_run_again_mysql() {
    a_function_that_saved_its_writes_itself_is_not_run_again(ConfigDialect::Mysql);
}

// PostgreSQL undoes the whole transaction on the failure of a statement; the others undo the statement alone.
fn a_failure_handled_before_a_commit_of_its_own_is_told_that_nothing_was_saved(
    kind: ConfigDialect,
) {
    let lost = kind == ConfigDialect::Postgres;
    for end in ["COMMIT", "/* app */ COMMIT", "COMMIT AND CHAIN"] {
        if kind == ConfigDialect::Sqlite && end == "COMMIT AND CHAIN" {
            continue;
        }
        let db = Database::open(kind);
        let run = |sql: &str| DBModel::execute(sql, &[]).map(|_| ());
        let runs = Mutex::new(0);
        let work = || {
            *runs.lock().unwrap() += 1;
            (db.m.create_tag)(900)?;
            assert!((db.m.create_tag)(900).is_err());
            run(end).map(|()| "value")
        };
        Middleware::run(|| {
            match transaction(work) {
                Ok(value) => assert_eq!((value, lost), ("value", false), "{end}"),
                Err(e) => assert!(
                    lost && e.message.contains("nothing was saved"),
                    "{end}: {}",
                    e.message
                ),
            }
            let saved: &[&str] = if lost { &[] } else { &["900"] };
            assert_eq!(
                (*runs.lock().unwrap(), db.tags()),
                (1, saved.iter().map(|t| t.to_string()).collect())
            );
            ok(run("DELETE FROM conf_tags WHERE id >= 900"));
            // A savepoint keeps the transaction
            ok(transaction(|| {
                (db.m.create_tag)(900)?;
                run("SAVEPOINT s")?;
                assert!((db.m.create_tag)(900).is_err());
                run("ROLLBACK TO SAVEPOINT s")?;
                run(end)
            }));
            assert_eq!(db.tags(), ["900"], "{end}");
        });
    }
}

// @verifies TX-10-4, TX-13, FR-007-01
#[test]
fn a_failure_handled_before_a_commit_of_its_own_is_told_that_nothing_was_saved_sqlite() {
    a_failure_handled_before_a_commit_of_its_own_is_told_that_nothing_was_saved(
        ConfigDialect::Sqlite,
    );
}

// @verifies TX-10-4, TX-13, FR-007-01
#[test]
fn a_failure_handled_before_a_commit_of_its_own_is_told_that_nothing_was_saved_postgres() {
    a_failure_handled_before_a_commit_of_its_own_is_told_that_nothing_was_saved(
        ConfigDialect::Postgres,
    );
}

// @verifies TX-10-4, TX-13, FR-007-01
#[test]
fn a_failure_handled_before_a_commit_of_its_own_is_told_that_nothing_was_saved_mysql() {
    a_failure_handled_before_a_commit_of_its_own_is_told_that_nothing_was_saved(
        ConfigDialect::Mysql,
    );
}

// @verifies TX-10-4, TX-1, TX-13
// MySQL has no statement that can be prepared and raises the failure of a deadlock.
#[test]
fn a_function_that_saved_a_part_and_handled_a_deadlock_after_it_is_not_run_again_postgres() {
    for last in [None, Some("COMMIT")] {
        let db = Database::open(ConfigDialect::Postgres);
        let runs = Mutex::new(0);
        let work = || {
            *runs.lock().unwrap() += 1;
            (db.m.create_tag)(900)?;
            DBModel::execute("COMMIT AND CHAIN", &[])?;
            (db.m.create_tag)(901)?;
            let deadlock = "DO $$ BEGIN RAISE EXCEPTION 'again' USING ERRCODE = '40P01'; END $$";
            assert!(DBModel::execute(deadlock, &[]).is_err());
            last.map_or(Ok(()), |sql| DBModel::execute(sql, &[]).map(|_| ()))
        };
        let options = TransactionOptions {
            retry_duration_ms: 1,
            ..TransactionOptions::default()
        };
        let failure = Middleware::run(|| DBModel::transaction(work, options)).unwrap_err();
        assert!(
            failure.message.contains("nothing was saved"),
            "{}",
            failure.message
        );
        assert_eq!(
            (*runs.lock().unwrap(), db.tags()),
            (1, vec!["900".to_string()])
        );
    }
}

fn a_rollback_to_a_savepoint_of_its_own_leaves_the_transaction_open(kind: ConfigDialect) {
    let db = Database::open(kind);
    let run = |sql: &str| DBModel::execute(sql, &[]).map(|_| ());
    let work = || {
        (db.m.create_tag)(900)?;
        run("SAVEPOINT s")?;
        (db.m.create_tag)(901)?;
        run("ROLLBACK\nTO SAVEPOINT s")?;
        (db.m.create_tag)(902)?;
        assert!(db.tags().is_empty());
        Ok(())
    };
    ok(Middleware::run(|| transaction(work)));
    assert_eq!(db.tags(), ["900", "902"]);
}

// @verifies TX-1, FR-007-01
#[test]
fn a_rollback_to_a_savepoint_of_its_own_leaves_the_transaction_open_sqlite() {
    a_rollback_to_a_savepoint_of_its_own_leaves_the_transaction_open(ConfigDialect::Sqlite);
}

// @verifies TX-1, FR-007-01
#[test]
fn a_rollback_to_a_savepoint_of_its_own_leaves_the_transaction_open_postgres() {
    a_rollback_to_a_savepoint_of_its_own_leaves_the_transaction_open(ConfigDialect::Postgres);
}

// @verifies TX-1, FR-007-01
#[test]
fn a_rollback_to_a_savepoint_of_its_own_leaves_the_transaction_open_mysql() {
    a_rollback_to_a_savepoint_of_its_own_leaves_the_transaction_open(ConfigDialect::Mysql);
}

fn after_an_end_of_its_own_the_function_writes_in_no_transaction_but_the_next_one(
    kind: ConfigDialect,
) {
    for (end, saved) in [("COMMIT", vec!["900"]), ("/* app */ ROLLBACK", vec![])] {
        let db = Database::open(kind);
        let ended = || {
            (db.m.create_tag)(900)?;
            DBModel::execute(end, &[])?;
            Ok("value")
        };
        Middleware::run(|| {
            let run = |sql: &str| DBModel::execute(sql, &[]).map(|_| ());
            let forget = || ok(run("DELETE FROM conf_tags WHERE id >= 900"));
            let writes: [&dyn Fn() -> Done; 2] =
                [&|| (db.m.create_tag)(901), &|| run("DELETE FROM conf_tags")];
            for write in writes {
                let failure = transaction(|| ended().and_then(|_| write())).unwrap_err();
                let said = &failure.message;
                assert!(
                    said.contains("requires a transaction. The function ended"),
                    "{said}"
                );
                assert_eq!(db.tags(), saved);
                forget();
            }
            let read = ok(transaction(|| ended().and_then(|_| (db.m.user)()))).2;
            let read: Vec<String> = read.iter().map(i64::to_string).collect();
            assert_eq!(read, saved);
            forget();
            undone(|| {
                ended()
                    .and_then(|_| run("BEGIN"))
                    .and_then(|()| (db.m.create_tag)(901))
            });
            assert_eq!(db.tags(), saved);
            forget();
            assert_eq!(ok(transaction(ended)), "value");
            assert_eq!(db.tags(), saved);
            ok(transaction(|| (db.m.create_tag)(901)));
            let mut all = saved.clone();
            all.push("901");
            assert_eq!(db.tags(), all);
        });
    }
}

// @verifies TX-10-4, TX-9-01, TX-10, FR-008-02
#[test]
fn after_an_end_of_its_own_the_function_writes_in_no_transaction_but_the_next_one_sqlite() {
    after_an_end_of_its_own_the_function_writes_in_no_transaction_but_the_next_one(
        ConfigDialect::Sqlite,
    );
}

// @verifies TX-10-4, TX-9-01, TX-10, FR-008-02
#[test]
fn after_an_end_of_its_own_the_function_writes_in_no_transaction_but_the_next_one_postgres() {
    after_an_end_of_its_own_the_function_writes_in_no_transaction_but_the_next_one(
        ConfigDialect::Postgres,
    );
}

// @verifies TX-10-4, TX-9-01, TX-10, FR-008-02
#[test]
fn after_an_end_of_its_own_the_function_writes_in_no_transaction_but_the_next_one_mysql() {
    after_an_end_of_its_own_the_function_writes_in_no_transaction_but_the_next_one(
        ConfigDialect::Mysql,
    );
}

fn a_relation_to_a_table_of_another_schema_and_to_one_of_another_database_gives_its_rows(
    kind: ConfigDialect,
) {
    let db = Database::open(kind);
    let other = std::env::temp_dir().join(format!("scp-other-{}.db", std::process::id()));
    let _ = std::fs::remove_file(&other);
    let make = match kind {
        ConfigDialect::Sqlite => {
            format!("ATTACH DATABASE '{}' AS scp_other", other.display())
        }
        ConfigDialect::Postgres => "CREATE SCHEMA scp_other".to_string(),
        ConfigDialect::Mysql => "CREATE DATABASE scp_other".to_string(),
    };
    let mut all = vec![
        make.clone(),
        "CREATE TABLE scp_other.conf_badges (id INT PRIMARY KEY, member_id INT NOT NULL, label TEXT)".to_string(),
        "INSERT INTO scp_other.conf_badges (id, member_id, label) VALUES (1, 1, 'gold'), (2, 2, 'tin'), (3, 1, 'iron')".to_string(),
    ];
    if kind == ConfigDialect::Mysql {
        all.insert(0, "DROP DATABASE IF EXISTS scp_other".to_string());
    }
    apart(&db.writer, all);
    apart(
        &db.reader,
        vec!["UPDATE conf_items SET id = id + 100".to_string()],
    );
    let named = DBConfigOptions {
        connection: Some("other".into()),
        ..DBConfigOptions::default()
    };
    DBModel::create_db_base(db.reader.clone(), named).unwrap();
    let rows = Middleware::run(|| {
        if kind == ConfigDialect::Sqlite {
            DBModel::execute(&make, &[])?; // a database is attached to a connection
        }
        (db.m.members)()
    });
    let labels = |of: &[&str]| of.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(
        ok(rows),
        [
            (labels(&["gold", "iron"]), vec![101, 102]),
            (labels(&["tin"]), vec![103, 104])
        ]
    );
}

fn a_relation_that_fails_does_so_for_each_use_that_waited_and_the_next_use_reads_it_again(
    kind: ConfigDialect,
) {
    let db = Database::open(kind);
    let sent = Arc::new(Mutex::new(0));
    let count = sent.clone();
    let hook = SqlHookFn(move |sql: &str, params: &[Value], next: &SqlNext| {
        if sql.starts_with("SELECT") && sql.contains("conf_posts") {
            *count.lock().unwrap() += 1;
            std::thread::sleep(Duration::from_millis(100)); // the other uses wait by then
        }
        next(sql, params)
    });
    let hook = create_middleware(Some(hook), None::<fn()>);
    use_middleware(&hook);
    let rename = |from: &str, to: &str| {
        apart(
            &db.writer,
            vec![format!("ALTER TABLE {from} RENAME TO {to}")],
        );
    };
    let done = Middleware::run(|| {
        (db.m.live_posts)(&|used| {
            rename("conf_posts", "conf_posts_away");
            let failed = used();
            assert!(
                failed
                    .iter()
                    .all(|got| got.as_ref().is_err_and(|e| e.contains("conf_posts"))),
                "{failed:?}"
            );
            assert_eq!((failed.len(), *sent.lock().unwrap()), (8, 1));
            rename("conf_posts_away", "conf_posts");
            for _ in 0..2 {
                let rows = used();
                let titles = |n: usize| vec!["writer".to_string(); usize::from(n % 3 != 2)];
                assert_eq!(rows, (0..8).map(|n| Ok(titles(n))).collect::<Vec<Uses>>());
                assert_eq!(*sent.lock().unwrap(), 2);
            }
        })
    });
    remove_middleware(&hook);
    ok(done);
}

// @verifies FR-030-08, FR-037-02
#[test]
fn a_relation_to_a_table_of_another_schema_and_to_one_of_another_database_gives_its_rows_sqlite() {
    a_relation_to_a_table_of_another_schema_and_to_one_of_another_database_gives_its_rows(
        ConfigDialect::Sqlite,
    );
}

// @verifies FR-030-08, FR-037-02
#[test]
fn a_relation_to_a_table_of_another_schema_and_to_one_of_another_database_gives_its_rows_postgres()
{
    a_relation_to_a_table_of_another_schema_and_to_one_of_another_database_gives_its_rows(
        ConfigDialect::Postgres,
    );
}

// @verifies FR-030-08, FR-037-02
#[test]
fn a_relation_to_a_table_of_another_schema_and_to_one_of_another_database_gives_its_rows_mysql() {
    a_relation_to_a_table_of_another_schema_and_to_one_of_another_database_gives_its_rows(
        ConfigDialect::Mysql,
    );
}

// @verifies FR-004-01, FR-004-04, FR-001-02
#[test]
fn a_relation_that_fails_does_so_for_each_use_that_waited_and_the_next_use_reads_it_again_sqlite() {
    a_relation_that_fails_does_so_for_each_use_that_waited_and_the_next_use_reads_it_again(
        ConfigDialect::Sqlite,
    );
}

// @verifies FR-004-01, FR-004-04, FR-001-02
#[test]
fn a_relation_that_fails_does_so_for_each_use_that_waited_and_the_next_use_reads_it_again_postgres()
{
    a_relation_that_fails_does_so_for_each_use_that_waited_and_the_next_use_reads_it_again(
        ConfigDialect::Postgres,
    );
}

// @verifies FR-004-01, FR-004-04, FR-001-02
#[test]
fn a_relation_that_fails_does_so_for_each_use_that_waited_and_the_next_use_reads_it_again_mysql() {
    a_relation_that_fails_does_so_for_each_use_that_waited_and_the_next_use_reads_it_again(
        ConfigDialect::Mysql,
    );
}

// @verifies CRUD-4-1
#[test]
fn a_middleware_is_given_the_write_mysql_is_sent_without_returning() {
    let _db = Database::open(ConfigDialect::Mysql);
    let sent = Arc::new(Mutex::new(Vec::new()));
    let log = sent.clone();
    ok(Middleware::run(|| {
        let hook = SqlHookFn(move |sql: &str, params: &[Value], next: &SqlNext| {
            log.lock().unwrap().push(sql.to_string());
            next(sql, params)
        });
        use_middleware(&create_middleware(Some(hook), None::<fn()>));
        undone(|| mysql::removePostsByAuthorReturning(1).map(drop));
        Ok::<(), BehaviorError>(())
    }));
    let sent = sent.lock().unwrap();
    let writes: Vec<&String> = sent
        .iter()
        .filter(|sql| sql.starts_with("DELETE"))
        .collect();
    assert_eq!(writes.len(), 1, "{sent:?}");
    assert!(!writes[0].contains("RETURNING"), "{writes:?}");
}

fn a_transaction_after_a_begin_of_the_application_is_not_begun_and_that_transaction_stays(
    kind: ConfigDialect,
) {
    let db = Database::open(kind);
    let run = |sql: &str| {
        DBModel::execute(sql, &[]).expect(sql);
    };
    let work = || (db.m.create_tag)(901);
    let refused = |connection: Option<AcquiredConnection>| {
        let options = TransactionOptions {
            connection,
            ..TransactionOptions::default()
        };
        let failure = DBModel::transaction(work, options).expect_err("a transaction is open");
        assert!(
            failure.message.contains("within a transaction"),
            "{}",
            failure.message
        );
    };
    Middleware::run(|| {
        run("begin");
        run("INSERT INTO conf_tags (id, label, post_id) VALUES (900, 'x', 10)");
        refused(None);
        let own = DBModel::query("SELECT id FROM conf_tags WHERE id >= 900", &[]).unwrap();
        assert_eq!(own.len(), 1);
        run("ROLLBACK");
        assert!(db.tags().is_empty());

        let connection = DBModel::acquire_connection().unwrap();
        run("BEGIN");
        refused(None);
        refused(Some(connection.clone()));
        run("COMMIT");
        let options = TransactionOptions {
            connection: Some(connection),
            ..TransactionOptions::default()
        };
        DBModel::transaction(work, options).unwrap();
        assert_eq!(db.tags(), ["901"]);

        // MySQL ends it before it creates a table
        run("BEGIN");
        run("CREATE TABLE conf_own (id INT)");
        if kind == ConfigDialect::Mysql {
            DBModel::transaction(|| Ok(()), TransactionOptions::default()).unwrap();
        } else {
            refused(None);
        }
        run("COMMIT");
    });
}

// @verifies TX-10-3, TX-10-03
#[test]
fn a_transaction_after_a_begin_of_the_application_is_not_begun_and_that_transaction_stays_sqlite() {
    a_transaction_after_a_begin_of_the_application_is_not_begun_and_that_transaction_stays(
        ConfigDialect::Sqlite,
    );
}

// @verifies TX-10-3, TX-10-03
#[test]
fn a_transaction_after_a_begin_of_the_application_is_not_begun_and_that_transaction_stays_postgres()
{
    a_transaction_after_a_begin_of_the_application_is_not_begun_and_that_transaction_stays(
        ConfigDialect::Postgres,
    );
}

// @verifies TX-10-3, TX-10-03
#[test]
fn a_transaction_after_a_begin_of_the_application_is_not_begun_and_that_transaction_stays_mysql() {
    a_transaction_after_a_begin_of_the_application_is_not_begun_and_that_transaction_stays(
        ConfigDialect::Mysql,
    );
}

fn a_transaction_the_application_left_open_ends_with_its_request(kind: ConfigDialect) {
    let db = Database::open(kind);
    let run = |sql: &str| {
        DBModel::execute(sql, &[]).expect(sql);
    };
    Middleware::run(|| {
        run("BEGIN");
        run("INSERT INTO conf_tags (id, label, post_id) VALUES (900, 'x', 10)");
    });
    Middleware::run(|| ok(transaction(|| (db.m.create_tag)(901))));
    assert_eq!(db.tags(), ["901"]);
    if kind == ConfigDialect::Postgres {
        Middleware::run(|| {
            run("BEGIN; DELETE FROM conf_tags WHERE id = 901; COMMIT");
            ok(transaction(|| (db.m.create_tag)(902)));
        });
        assert_eq!(db.tags(), ["902"]);
    }
}

// @verifies TX-10-3
#[test]
fn a_transaction_the_application_left_open_ends_with_its_request_sqlite() {
    a_transaction_the_application_left_open_ends_with_its_request(ConfigDialect::Sqlite);
}

// @verifies TX-10-3
#[test]
fn a_transaction_the_application_left_open_ends_with_its_request_postgres() {
    a_transaction_the_application_left_open_ends_with_its_request(ConfigDialect::Postgres);
}

// @verifies TX-10-3
#[test]
fn a_transaction_the_application_left_open_ends_with_its_request_mysql() {
    a_transaction_the_application_left_open_ends_with_its_request(ConfigDialect::Mysql);
}
