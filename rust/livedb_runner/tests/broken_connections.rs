//! A connection whose statement took too long, and one that broke, on each server: the scenarios the other languages run too.
//! Gated like the other live suites:
//!   LITEDBMODEL_LIVEDB=1 cargo test -p livedb_runner --features livedb --test broken_connections

#![cfg(feature = "livedb")]

#[path = "own_database/mod.rs"]
mod own_database;

use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::channel;
use std::sync::{Arc, Barrier};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::{
    BehaviorError, ConfigDialect, DBConfig, DBConfigOptions, DBModel, TransactionOptions,
};
use own_database::{config, int, ok, Database};

fn session(kind: ConfigDialect) -> i64 {
    let sql = match kind {
        ConfigDialect::Postgres => "SELECT pg_backend_pid()::bigint AS s",
        _ => "SELECT @@pseudo_thread_id AS s", // it calls no function, so it is sent again
    };
    int(&ok(DBModel::query(sql, &[]))[0], "s")
}

/// The sessions of three requests at the same time: nobody uses them afterwards.
fn sessions(kind: ConfigDialect, first: Option<&str>) -> Vec<i64> {
    const TOGETHER: usize = 6; // more than the connections a retry looks at, and all of the pool
    let together = Barrier::new(TOGETHER);
    let request = || {
        Middleware::run(|| {
            if let Some(sql) = first {
                DBModel::execute(sql, &[]).unwrap();
            }
            let used = session(kind);
            together.wait();
            used
        })
    };
    std::thread::scope(|threads| {
        let requests = [(); TOGETHER].map(|()| threads.spawn(request));
        requests.map(|r| r.join().unwrap()).to_vec()
    })
}

type Statement<'a> = &'a dyn Fn() -> Result<(), BehaviorError>;

fn save(v: i64) -> Result<(), BehaviorError> {
    DBModel::execute(&format!("INSERT INTO t (v) VALUES ({v})"), &[]).map(|_| ())
}

fn a_connection_is_used_again_after_a_statement_over_its_time_failed(kind: ConfigDialect) {
    let db = Database::open(kind, "scp_broken_connections_rust", Some(1));
    // The limit of MySQL is not one of SLEEP().
    let (slow, said) = match kind {
        ConfigDialect::Postgres => ("SELECT pg_sleep(20)::text AS v", "57014"),
        _ => (
            "SELECT COUNT(*) AS n FROM information_schema.COLLATIONS a, information_schema.COLLATIONS b, information_schema.COLLATIONS c \
             WHERE SHA2(CONCAT(a.ID, b.ID, c.ID, RAND()), 256) > ''",
            "maximum statement execution time exceeded",
        ),
    };
    Middleware::run(|| {
        let (used, from) = (session(kind), Instant::now());
        let failure = DBModel::query(slow, &[]).unwrap_err().message;
        assert!(failure.contains(said), "{failure}");
        assert!(from.elapsed() < Duration::from_secs(5));
        assert_eq!(session(kind), used);
        let work = || {
            assert_eq!(session(kind), used);
            save(1)
        };
        ok(DBModel::transaction(work, TransactionOptions::default()));
    });
    assert_eq!(db.see("SELECT v FROM t"), [1]);
}

// @verifies FR-040-02, FR-040-03
#[test]
fn a_connection_is_used_again_after_a_statement_over_its_time_failed_postgres() {
    a_connection_is_used_again_after_a_statement_over_its_time_failed(ConfigDialect::Postgres);
}

// @verifies FR-040-02, FR-040-03
#[test]
fn a_connection_is_used_again_after_a_statement_over_its_time_failed_mysql() {
    a_connection_is_used_again_after_a_statement_over_its_time_failed(ConfigDialect::Mysql);
}

/// Ends the session `id` from outside.
fn kill(db: &Database, kind: ConfigDialect, id: i64) {
    let (kill, alive) = match kind {
        ConfigDialect::Postgres => (
            format!("SELECT CASE WHEN pg_terminate_backend({id}) THEN 1 ELSE 0 END::bigint AS v"),
            format!("SELECT pid::bigint AS v FROM pg_stat_activity WHERE pid = {id}"),
        ),
        _ => (
            format!("KILL {id}"),
            format!("SELECT id AS v FROM information_schema.processlist WHERE id = {id}"),
        ),
    };
    db.see(&kill);
    let until = Instant::now() + Duration::from_secs(5);
    while !db.see(&alive).is_empty() {
        assert!(Instant::now() < until, "{id} is still there");
    }
}

fn a_connection_that_broke_in_a_transaction_takes_the_transaction_with_it(kind: ConfigDialect) {
    let db = Database::open(kind, "scp_broken_connections_rust", None);
    // The function goes on after the failures.
    let work = || {
        let used = session(kind);
        save(1)?;
        kill(&db, kind, used);
        assert!([save(2), save(3)].iter().all(Result::is_err));
        Ok(())
    };
    Middleware::run(|| {
        assert!(DBModel::transaction(work, TransactionOptions::default()).is_err());
    });
    assert!(db.see("SELECT v FROM t").is_empty());
}

// @verifies FR-040-01
#[test]
fn a_connection_that_broke_in_a_transaction_takes_the_transaction_with_it_postgres() {
    a_connection_that_broke_in_a_transaction_takes_the_transaction_with_it(ConfigDialect::Postgres);
}

// @verifies FR-040-01
#[test]
fn a_connection_that_broke_in_a_transaction_takes_the_transaction_with_it_mysql() {
    a_connection_that_broke_in_a_transaction_takes_the_transaction_with_it(ConfigDialect::Mysql);
}

// @verifies FR-040-01, FR-040-04
#[test]
fn a_connection_that_broke_while_nobody_used_it_is_not_the_one_of_the_next_request_postgres() {
    the_next_request_has_another_connection(ConfigDialect::Postgres, None);
}

// @verifies FR-040-01, FR-040-04, TX-16
#[test]
fn a_connection_that_broke_while_nobody_used_it_is_not_the_one_of_the_next_request_mysql() {
    the_next_request_has_another_connection(ConfigDialect::Mysql, None);
}

// @verifies FR-040-01, FR-040-04, TX-16
#[test]
fn a_connection_the_server_closed_after_its_time_is_not_the_one_of_the_next_request_mysql() {
    the_next_request_has_another_connection(
        ConfigDialect::Mysql,
        Some("SET SESSION wait_timeout = 1"),
    );
}

/// `ends`: what each connection runs for the server to close it by itself; `None`: another connection ends them.
fn the_next_request_has_another_connection(kind: ConfigDialect, ends: Option<&str>) {
    let db = Database::open(kind, "scp_broken_connections_rust", None);
    let read = || DBModel::query("SELECT v FROM t", &[]).map(|_| ());
    let once = TransactionOptions {
        retry_on_error: false,
        ..TransactionOptions::default()
    };
    let write = || DBModel::transaction(|| save(7), once.clone());
    let raw = || DBModel::execute("CREATE TABLE u (v INTEGER)", &[]).map(|_| ());
    let count = || DBModel::query("SELECT COUNT(*) AS n FROM t", &[]).map(|_| ());
    let calls = || DBModel::query("SELECT COALESCE(1, 0) AS n FROM t", &[]).map(|_| ());
    let mut uses: Vec<(&str, Statement)> =
        vec![("a read", &read), ("a write", &write), ("a count", &count)];
    // MySQL is asked before a statement that may not be sent twice, but only after a second.
    if kind == ConfigDialect::Postgres || ends.is_some() {
        uses.push(("raw SQL", &raw));
        uses.push(("a read that calls a function", &calls));
    }
    for (name, next) in uses {
        let broken = sessions(kind, ends);
        match ends {
            None => broken.iter().for_each(|id| kill(&db, kind, *id)),
            Some(_) => std::thread::sleep(Duration::from_millis(1500)),
        }
        Middleware::run(|| {
            next().unwrap_or_else(|e| panic!("{name}: {}", e.message));
            assert!(!broken.contains(&session(kind)), "{name}");
        });
    }
    assert_eq!(db.see("SELECT v FROM t"), [7]);
}

/// A statement that is not sent again fails at most once, however many connections broke, writes nothing then, and succeeds in
/// the next requests. It succeeds at once where more than a second went by since the connection was last taken: the server is asked then.
// @verifies FR-040-04, TX-8, TX-16
#[test]
fn a_statement_that_is_not_sent_again_fails_once_and_writes_nothing_mysql() {
    let kind = ConfigDialect::Mysql;
    let db = Database::open(kind, "scp_broken_connections_rust", None);
    let made = "SELECT COUNT(*) AS v FROM information_schema.tables WHERE table_name = 'u' AND table_schema = DATABASE()";
    let read = || DBModel::query("SELECT MAX(v) AS n FROM t", &[]).map(|_| ());
    let write = || DBModel::execute("CREATE TABLE IF NOT EXISTS u (v INTEGER)", &[]).map(|_| ());
    let uses: [(&str, Statement, i64); 2] = [
        ("a read that calls a function", &read, 0),
        ("a write outside a transaction", &write, 1),
    ];
    for (name, statement, tables) in uses {
        let broken = sessions(kind, None);
        broken.iter().for_each(|id| kill(&db, kind, *id));
        if let Err(e) = Middleware::run(statement) {
            let lost = "error communicating with database";
            assert!(e.message.contains(lost), "{name}: {}", e.message);
            assert_eq!(db.see(made), [0], "{name}");
        }
        for _ in broken {
            Middleware::run(|| ok(statement()));
        }
        assert_eq!(db.see(made), [tables], "{name}");
    }
}

/// All of them broke, and the first ones taken were not used for a second: that they broke is known for the last one, too,
/// which was used since.
// @verifies FR-040-04, TX-8, TX-16
#[test]
fn a_connection_used_a_moment_ago_is_asked_after_an_older_one_was_found_broken_mysql() {
    let kind = ConfigDialect::Mysql;
    let db = Database::open(kind, "scp_broken_connections_rust", None);
    let broken = sessions(kind, None);
    std::thread::sleep(Duration::from_millis(1100));
    let used = Middleware::run(|| session(kind));
    assert!(broken.contains(&used));
    broken.iter().for_each(|id| kill(&db, kind, *id));
    for _ in broken {
        Middleware::run(|| {
            ok(DBModel::execute(
                "CREATE TABLE IF NOT EXISTS u (v INTEGER)",
                &[],
            ))
        });
    }
}

/// A port that passes what it gets on to MySQL until it is shut, and refuses connections from then on.
struct Door {
    port: u16,
    open: Arc<AtomicBool>,
    keeper: JoinHandle<Vec<TcpStream>>,
}

impl Door {
    fn to(server: (String, u16)) -> Door {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let open = Arc::new(AtomicBool::new(true));
        let is_open = open.clone();
        let keeper = std::thread::spawn(move || {
            let mut through = Vec::new();
            while is_open.load(Ordering::SeqCst) {
                let Ok((client, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                };
                client.set_nonblocking(false).unwrap();
                let server = TcpStream::connect(&server).unwrap();
                for (from, to) in [(&client, &server), (&server, &client)] {
                    let (mut from, mut to) = (from.try_clone().unwrap(), to.try_clone().unwrap());
                    std::thread::spawn(move || std::io::copy(&mut from, &mut to));
                }
                through.extend([client, server]);
            }
            through
        });
        Door { port, open, keeper }
    }

    fn shut(self) {
        self.open.store(false, Ordering::SeqCst);
        for stream in self.keeper.join().unwrap() {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
}

/// The server is gone together with the connection: the next request fails after the time the configuration has for opening
/// one, as it does without a connection to begin with.
// @verifies FR-040-04, CONF-8, TX-16
#[test]
fn a_request_on_a_broken_connection_waits_no_longer_than_the_time_for_a_new_one_mysql() {
    let db = Database::open(ConfigDialect::Mysql, "scp_broken_connections_rust", None);
    let read = || DBModel::query("SELECT v FROM t", &[]).map(|_| ());
    let write = || DBModel::transaction(|| save(7), TransactionOptions::default());
    let count = || DBModel::query("SELECT COUNT(*) AS n FROM t", &[]).map(|_| ());
    type Use = fn() -> Result<(), BehaviorError>;
    let uses: [(&str, Use); 3] = [
        ("a read", read),
        ("a transaction", write),
        ("a count", count),
    ];
    for (name, next) in uses {
        let own = config(ConfigDialect::Mysql, "scp_broken_connections_rust");
        let door = Door::to((own.host.clone().unwrap(), own.port.unwrap()));
        let through = DBConfig {
            host: Some("127.0.0.1".into()),
            port: Some(door.port),
            max: Some(1),
            timeout: Some(1),
            ..own
        };
        DBModel::set_config(through, DBConfigOptions::default()).unwrap();
        Middleware::run(|| ok(read()));
        door.shut();
        let (done, waits) = channel();
        std::thread::spawn(move || done.send(Middleware::run(next).is_err()));
        // A transaction is tried again as often as its options say.
        let failed = waits.recv_timeout(Duration::from_secs(15));
        assert_eq!(failed, Ok(true), "{name}");
    }
    assert!(db.see("SELECT v FROM t").is_empty());
}
