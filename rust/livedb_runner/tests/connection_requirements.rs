//! A relation to a model of another database, on each kind of database, by the route of generated code. The two
//! databases are this file's own. Gated like the other live suites:
//!   LITEDBMODEL_LIVEDB=1 cargo test -p livedb_runner --features livedb --test connection_requirements

#![cfg(feature = "livedb")]

use litedbmodel_runtime::internal::{execute_sql, WireRow, WireValue};
use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{BehaviorError, ConfigDialect, DBConfig, DBConfigOptions, DBModel};

const PARENTS: &str = "scp_relation_rust_a";
const CHILDREN: &str = "scp_relation_rust_b";

fn env(k: &str, d: &str) -> String {
    let set = std::env::var(k).ok().filter(|s| !s.is_empty());
    set.unwrap_or_else(|| d.to_string())
}

fn config(kind: ConfigDialect, database: &str) -> DBConfig {
    let (at, port, user, password) = match kind {
        ConfigDialect::Postgres => (
            "TEST_DB",
            "5433",
            ("TEST_DB_USER", "testuser"),
            "TEST_DB_PASSWORD",
        ),
        ConfigDialect::Mysql => (
            "TEST_MYSQL",
            "3307",
            ("TEST_MYSQL_ROOT_USER", "root"),
            "TEST_MYSQL_ROOT_PASSWORD",
        ),
        ConfigDialect::Sqlite => {
            let file = format!("{database}-{}.db", std::process::id());
            return DBConfig {
                driver: Some(kind),
                database: std::env::temp_dir().join(file).to_str().unwrap().into(),
                ..DBConfig::default()
            };
        }
    };
    DBConfig {
        driver: Some(kind),
        host: Some(env(&format!("{at}_HOST"), "127.0.0.1")),
        port: Some(env(&format!("{at}_PORT"), port).parse().unwrap()),
        database: database.into(),
        timeout: env("LITEDBMODEL_ACQUIRE_TIMEOUT_SECS", "").parse().ok(),
        user: Some(env(user.0, user.1)),
        password: Some(env(password, "testpass")),
        ..DBConfig::default()
    }
}

/// The rows of `sql` on the database named `db` (`None`: the default one), by the route of a generated read.
fn rows(sql: &str, db: Option<&str>) -> Result<Vec<Vec<String>>, BehaviorError> {
    let opts = db.map(|name| WireRow {
        entries: vec![
            ("db".into(), WireValue::Str(name.to_string().into())),
            ("parts".into(), WireValue::Null),
            ("guard".into(), WireValue::Null),
            ("cast".into(), WireValue::Null),
        ],
    });
    let rows = execute_sql(sql, vec![], "", "", 0, 0, opts)?;
    let cell = |value: &WireValue| match value {
        WireValue::Int(n) => n.to_string(),
        WireValue::Str(s) => s.to_string(),
        other => panic!("{other:?}"),
    };
    let cells = |row: &WireValue| match row {
        WireValue::Row(r) => r.entries.iter().map(|(_, value)| cell(value)).collect(),
        other => panic!("{other:?}"),
    };
    Ok(rows.iter().map(cells).collect())
}

/// Each user of the default database, with the titles of its posts in the database named `db`: the statements
/// of a generated relation.
fn users_with_posts(db: Option<&str>) -> Result<Vec<(String, Vec<String>)>, BehaviorError> {
    let users = rows("SELECT id, name FROM rel_users ORDER BY id", None)?;
    let posts = rows(
        "SELECT user_id, title FROM rel_posts WHERE user_id IN (1, 2) ORDER BY title",
        db,
    )?;
    let titles_of = |id: &str| {
        let own = posts.iter().filter(|post| post[0] == id);
        own.map(|post| post[1].clone()).collect()
    };
    Ok(users
        .into_iter()
        .map(|user| (user[1].clone(), titles_of(&user[0])))
        .collect())
}

fn make(kind: ConfigDialect) {
    let run = |config: DBConfig, statements: &[&str]| {
        DBModel::set_config(config, DBConfigOptions::default()).unwrap();
        Middleware::run(|| {
            for sql in statements {
                let done = DBModel::execute(sql, &[]);
                done.unwrap_or_else(|e| panic!("{sql}: {}", e.message));
            }
        });
    };
    if kind == ConfigDialect::Sqlite {
        for name in [PARENTS, CHILDREN] {
            let _ = std::fs::remove_file(config(kind, name).database);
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
        for name in [PARENTS, CHILDREN] {
            let drop = format!("DROP DATABASE IF EXISTS {name}{force}");
            run(
                config(kind, &admin),
                &[&drop, &format!("CREATE DATABASE {name}")],
            );
        }
    }
    run(
        config(kind, CHILDREN),
        &[
            "CREATE TABLE rel_posts (user_id INT NOT NULL, title VARCHAR(9) NOT NULL)",
            "INSERT INTO rel_posts (user_id, title) VALUES (1, 'a1'), (1, 'a2'), (3, 'c1')",
        ],
    );
    run(
        config(kind, PARENTS),
        &[
            "CREATE TABLE rel_users (id INT PRIMARY KEY, name VARCHAR(9) NOT NULL)",
            "INSERT INTO rel_users (id, name) VALUES (1, 'Ada'), (2, 'Bob')",
        ],
    );
    let named = DBConfigOptions {
        connection: Some("posts".into()),
        ..DBConfigOptions::default()
    };
    DBModel::create_db_base(config(kind, CHILDREN), named).expect("the second database");
}

/// The configuration of the process is one: the tests take turns.
static TURN: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn a_relation_to_a_model_of_another_database_gives_its_rows(kind: ConfigDialect) {
    let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    make(kind);
    Middleware::run(|| {
        let found = users_with_posts(Some("posts")).unwrap_or_else(|e| panic!("{}", e.message));
        let titles = |of: &[&str]| of.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            found,
            [
                ("Ada".to_string(), titles(&["a1", "a2"])),
                ("Bob".to_string(), titles(&[]))
            ],
            "{kind:?}"
        );
        // Neither database has the table of the other: a statement on the wrong one fails.
        let failure = users_with_posts(None).expect_err("the posts are not in the database");
        assert!(failure.message.contains("rel_posts"), "{}", failure.message);
    });
}

// @verifies FR-037-02
#[test]
fn a_relation_to_a_model_of_another_database_gives_its_rows_sqlite() {
    a_relation_to_a_model_of_another_database_gives_its_rows(ConfigDialect::Sqlite);
}

// @verifies FR-037-02
#[test]
fn a_relation_to_a_model_of_another_database_gives_its_rows_postgres() {
    a_relation_to_a_model_of_another_database_gives_its_rows(ConfigDialect::Postgres);
}

// @verifies FR-037-02
#[test]
fn a_relation_to_a_model_of_another_database_gives_its_rows_mysql() {
    a_relation_to_a_model_of_another_database_gives_its_rows(ConfigDialect::Mysql);
}
