//! A web server written the way the README shows it: `DBModel::set_config` once, the generated
//! functions as plain calls inside `web::blocking`, `DBModel::transaction` for a transaction, and
//! `.layer(LiteDBModelLayer::new())` as the one line at startup. On a real axum server and live
//! PostgreSQL, and (5) on MySQL and SQLite too:
//!
//!   (1) all SQL of one request runs on one connection (also across separate `web::blocking` calls)
//!   (2) the connection goes back to the pool after the response
//!   (3) two concurrent requests use different connections; one's ROLLBACK does not touch the other
//!   (4) a client that disconnects mid-request does not leak the connection
//!   (5) a call beside a transaction of the same request waits for its end, and is no part of it
//!
//! Gated like the other live suites (`LITEDBMODEL_LIVEDB`); needs the `web` and `livedb` features:
//!   LITEDBMODEL_LIVEDB=1 cargo test -p litedbmodel_runtime --features livedb,web --test web_request_scope

#![cfg(all(feature = "web", feature = "livedb"))]

use std::net::SocketAddr;
use std::sync::Mutex;
use std::time::Duration;

use axum::extract::Path;
use axum::routing::get;
use axum::Router;
use litedbmodel_runtime::internal::execute_sql;
use litedbmodel_runtime::internal::WireValue;
use litedbmodel_runtime::middleware::Middleware;
use litedbmodel_runtime::web::{blocking, LiteDBModelLayer};
use litedbmodel_runtime::{
    close_all_pools, BehaviorError, ConfigDialect, DBConfig, DBConfigOptions, DBModel,
    TransactionOptions, Value,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

mod common;

// @implements REQ-1, REQ-2
const GATE: &str = "LITEDBMODEL_LIVEDB";
// @implements REQ-1, REQ-2
const TBL: &str = "scp_web_scope_rust";

/// The configuration of the process is one: the tests take turns.
static TURN: Mutex<()> = Mutex::new(());
/// What gives the connection a statement runs on, on the configured database.
static SESSION: Mutex<&str> = Mutex::new("SELECT 1 AS pid");

// ── What the generated code would be: functions that run SQL through the leaf ───────

// @implements REQ-1, REQ-2
fn query(sql: &str, params: Vec<WireValue>) -> Result<Vec<WireValue>, BehaviorError> {
    execute_sql(sql, params, "", "", 0, 0, None)
}

/// Which connection ran the statement.
// @implements REQ-2
fn backend_pid() -> Result<i64, BehaviorError> {
    let session = *SESSION.lock().unwrap();
    match &query(session, vec![])?[0] {
        WireValue::Row(row) => match &row.entries[0].1 {
            WireValue::Int(pid) => Ok(*pid),
            _ => panic!("pid cell"),
        },
        _ => panic!("pid row"),
    }
}

// @implements REQ-1, REQ-2
fn insert_row(id: i64) -> Result<(), BehaviorError> {
    let insert = format!("INSERT INTO {TBL} (id, val) VALUES (?, 'web')");
    DBModel::execute(&insert, &[Value::Int(id)]).map(|_| ())
}

// @implements REQ-1, REQ-2
fn count_rows(id: i64) -> usize {
    Middleware::run(|| {
        query(
            &format!("SELECT id FROM {TBL} WHERE id = ?"),
            vec![WireValue::Int(id)],
        )
        .unwrap()
        .len()
    })
}

// ── The app under test: handlers call the generated functions, nothing else ───────

/// Three reads in ONE `web::blocking` call.
// @implements REQ-2
async fn reads() -> String {
    let pids = blocking(|| (0..3).map(|_| backend_pid().unwrap()).collect::<Vec<_>>())
        .await
        .unwrap();
    join(&pids)
}

/// One read in each of two separate `web::blocking` calls (the handler awaits between them).
// @implements REQ-2
async fn two_calls() -> String {
    let mut pids = Vec::new();
    for _ in 0..2 {
        pids.push(blocking(|| backend_pid().unwrap()).await.unwrap());
        tokio::task::yield_now().await;
    }
    join(&pids)
}

/// A transaction that inserts row `id`, holds `ms` ms, then commits (`commit` = 1) or rolls back.
// @implements REQ-1, TX-10
async fn transaction(Path((id, commit, ms)): Path<(i64, u8, u64)>) -> String {
    let (pid, committed) = blocking(move || {
        let pid = std::cell::Cell::new(0);
        let outcome = DBModel::transaction(
            || {
                insert_row(id)?;
                pid.set(backend_pid()?);
                std::thread::sleep(Duration::from_millis(ms));
                if commit == 1 {
                    Ok(())
                } else {
                    Err(BehaviorError::new("ROLL_BACK", "roll back"))
                }
            },
            TransactionOptions::default(),
        );
        (pid.get(), outcome.is_ok())
    })
    .await
    .unwrap();
    format!("{pid},{committed}")
}

/// A transaction that inserts row `id` and rolls back after 300 ms, and beside it a call that counts that row and inserts
/// the next one: the count.
// @implements REQ-2
async fn beside(Path(id): Path<i64>) -> String {
    let transaction = transaction(Path((id, 0, 300)));
    let other = async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        blocking(move || {
            let seen = count_rows(id);
            insert_row(id + 1).unwrap();
            seen
        })
        .await
        .unwrap()
    };
    let (_, seen) = tokio::join!(transaction, other);
    seen.to_string()
}

/// A read, a pause of `ms` ms inside the blocking call, and another read.
// @implements REQ-2
async fn slow(Path(ms): Path<u64>) -> String {
    let pids = blocking(move || {
        let first = backend_pid().unwrap();
        std::thread::sleep(Duration::from_millis(ms));
        vec![first, backend_pid().unwrap()]
    })
    .await
    .unwrap();
    join(&pids)
}

// @implements REQ-2
fn join(pids: &[i64]) -> String {
    pids.iter()
        .map(i64::to_string)
        .collect::<Vec<_>>()
        .join(",")
}

// @implements REQ-1
async fn serve() -> SocketAddr {
    let app = Router::new()
        .route("/reads", get(reads))
        .route("/two", get(two_calls))
        .route("/tx/{id}/{commit}/{ms}", get(transaction))
        .route("/slow/{ms}", get(slow))
        .route("/beside/{id}", get(beside))
        .layer(LiteDBModelLayer::new().wait(Duration::from_secs(5)));
    serve_app(app).await
}

// @implements REQ-1
async fn serve_app(app: Router) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    addr
}

// ── A bare HTTP/1.1 client ──────────────────────────────────────────────────────

// @implements REQ-1
async fn send(addr: SocketAddr, path: &str) -> TcpStream {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let request = format!("GET {path} HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    stream
}

// @implements REQ-1
async fn get_body(addr: SocketAddr, path: &str) -> String {
    let mut stream = send(addr, path).await;
    let mut response = String::new();
    stream.read_to_string(&mut response).await.unwrap();
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    response.split("\r\n\r\n").nth(1).unwrap_or("").to_string()
}

// @implements REQ-2
fn pids_of(body: &str) -> Vec<i64> {
    body.split(',').map(|p| p.parse().unwrap()).collect()
}

/// Startup: the one `set_config` of the process (a new pool of `max` connections), and the table.
// @implements CONF-1
fn configure(kind: ConfigDialect, max: u32) {
    let server = |prefix: &str, port: &str, database: String| DBConfig {
        host: Some(common::env(&format!("{prefix}_HOST"), "127.0.0.1")),
        port: Some(
            common::env(&format!("{prefix}_PORT"), port)
                .parse()
                .unwrap(),
        ),
        database,
        user: Some(common::env(&format!("{prefix}_USER"), "testuser")),
        password: Some(common::env(&format!("{prefix}_PASSWORD"), "testpass")),
        ..DBConfig::default()
    };
    let (session, database) = match kind {
        ConfigDialect::Postgres => (
            "SELECT pg_backend_pid() AS pid",
            server("TEST_DB", "5433", common::env("TEST_DB_NAME", "testdb")),
        ),
        ConfigDialect::Mysql => (
            "SELECT CONNECTION_ID() AS pid",
            server("TEST_MYSQL", "3307", common::env("TEST_MYSQL_DB", "testdb")),
        ),
        ConfigDialect::Sqlite => {
            let file = std::env::temp_dir().join(format!("{TBL}-{}.db", std::process::id()));
            let database = file.to_str().unwrap().into();
            let config = DBConfig {
                database,
                ..DBConfig::default()
            };
            ("SELECT 1 AS pid", config)
        }
    };
    *SESSION.lock().unwrap() = session;
    let config = DBConfig {
        driver: Some(kind),
        max: Some(max),
        timeout: Some(4),
        ..database
    };
    DBModel::set_config(config, DBConfigOptions::default()).expect("set_config");
    Middleware::run(|| {
        for ddl in [
            format!("DROP TABLE IF EXISTS {TBL}"),
            format!("CREATE TABLE {TBL} (id INTEGER PRIMARY KEY, val VARCHAR(8) NOT NULL)"),
        ] {
            DBModel::execute(&ddl, &[]).expect("reset");
        }
    });
}

/// Take a connection out of the pool the way another request would, waiting up to ~3s: it only succeeds
/// once every connection a finished request held has gone back.
// @implements REQ-2
fn pool_has_a_free_connection() -> bool {
    for _ in 0..30 {
        if Middleware::run(backend_pid).is_ok() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    false
}

// @implements REQ-1
fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .unwrap()
}

// @verifies REQ-1, REQ-2, FR-006-01, REQ-2-01, FR-005-01, FR-005-04, FR-006-03
#[test]
fn a_web_server_written_the_readme_way_postgres() {
    common::require_live_db(GATE);
    let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    let rt = runtime();

    // SQL before any configuration fails with the line to write.
    let unconfigured = Middleware::run(backend_pid).expect_err("no configuration yet");
    assert!(
        unconfigured.message.contains("DBModel::set_config"),
        "{}",
        unconfigured.message
    );

    // (1)(2) a pool of ONE connection: one connection per request, and it is free after the response.
    configure(ConfigDialect::Postgres, 1);
    let addr = rt.block_on(serve());
    let p = pids_of(&rt.block_on(get_body(addr, "/reads")));
    assert_eq!(p.len(), 3);
    assert!(
        p.iter().all(|x| *x == p[0]),
        "one connection per request: {p:?}"
    );
    let t = pids_of(&rt.block_on(get_body(addr, "/two")));
    assert_eq!(t[0], t[1], "separate calls of one request share it: {t:?}");
    assert!(
        pool_has_a_free_connection(),
        "the connection did not go back after the response"
    );
    println!("web (1)(2) one connection per request, returned after the response: green");

    // (3) A inserts row 1 and rolls back after 600ms; B inserts row 2 and commits meanwhile.
    configure(ConfigDialect::Postgres, 4);
    let addr = rt.block_on(serve());
    let (a, b) = rt.block_on(async {
        tokio::join!(get_body(addr, "/tx/1/0/600"), get_body(addr, "/tx/2/1/100"))
    });
    let (a_pid, a_ok) = a.split_once(',').unwrap();
    let (b_pid, b_ok) = b.split_once(',').unwrap();
    assert_ne!(a_pid, b_pid, "concurrent requests share no connection");
    assert_eq!((a_ok, b_ok), ("false", "true"));
    assert_eq!(count_rows(1), 0, "A's ROLLBACK undid A's row");
    assert_eq!(count_rows(2), 1, "A's ROLLBACK did not touch B's commit");
    assert!(pool_has_a_free_connection());
    println!("web (3) concurrent requests, separate connections, ROLLBACK isolated: green");

    // (4) the request holds the pool's only connection for ~1s; the client goes away after 200ms.
    configure(ConfigDialect::Postgres, 1);
    let addr = rt.block_on(serve());
    rt.block_on(async {
        let stream = send(addr, "/slow/1000").await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        drop(stream);
        tokio::time::sleep(Duration::from_millis(1500)).await;
    });
    assert!(
        pool_has_a_free_connection(),
        "the connection did not go back after the client disconnected"
    );
    println!("web (4) client disconnect returns the connection: green");

    // (5)
    beside_its_transaction(&rt, addr);
    println!("web (5) a call beside the transaction waits for its end: green");
}

/// One request: a statement beside its transaction sees nothing uncommitted, and the ROLLBACK leaves it.
fn beside_its_transaction(rt: &tokio::runtime::Runtime, addr: SocketAddr) {
    let body = rt.block_on(get_body(addr, "/beside/10"));
    assert!(
        body.ends_with('0'),
        "the count beside the transaction: {body}"
    );
    assert_eq!((count_rows(10), count_rows(11)), (0, 1));
}

fn a_call_beside_the_transaction_waits_for_its_end(kind: ConfigDialect) {
    let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    let rt = runtime();
    configure(kind, 1);
    let addr = rt.block_on(serve());
    beside_its_transaction(&rt, addr);
    close_all_pools();
}

// @verifies FR-005-04, FR-006-01
#[test]
fn a_call_beside_the_transaction_waits_for_its_end_mysql() {
    common::require_live_db(GATE);
    a_call_beside_the_transaction_waits_for_its_end(ConfigDialect::Mysql);
}

// @verifies FR-005-04, FR-006-01
#[test]
fn a_call_beside_the_transaction_waits_for_its_end_sqlite() {
    a_call_beside_the_transaction_waits_for_its_end(ConfigDialect::Sqlite);
}

// ── The scope of each request, by the layer and by hand ─────────────────────────

/// How the SQL of a request ends: it goes well, a statement fails, or the call panics.
// @implements REQ-2
fn ends(how: &str) -> Result<Vec<i64>, BehaviorError> {
    let first = backend_pid()?;
    let written = || DBModel::query(&format!("SELECT COUNT(*) FROM {TBL}"), &[]).and(backend_pid());
    let second = DBModel::transaction(written, TransactionOptions::default())?;
    match how {
        "failure" => query("SELECT no_such_column", vec![]).map(|_| vec![]),
        "panic" => panic!("in the call"),
        _ => Ok(vec![first, second, backend_pid()?]),
    }
}

// @implements REQ-2
fn answer(pids: Result<Vec<i64>, BehaviorError>) -> String {
    pids.map_or("failed".into(), |pids| join(&pids))
}

/// A handler of a server with the layer.
// @implements REQ-1
async fn by_the_layer(Path(how): Path<String>) -> String {
    answer(blocking(move || ends(&how)).await.unwrap())
}

/// A handler that opens the scope of its request itself.
// @implements REQ-1
async fn by_hand(Path(how): Path<String>) -> String {
    answer(
        blocking(move || Middleware::run(|| ends(&how)))
            .await
            .unwrap(),
    )
}

/// A handler that opens none.
// @implements REQ-1
async fn by_none() -> String {
    blocking(|| format!("{:?}", backend_pid())).await.unwrap()
}

/// The answer to `path` on `stream`, which stays open for the next request.
// @implements REQ-1
async fn next_body(stream: &mut TcpStream, path: &str) -> String {
    let request = format!("GET {path} HTTP/1.1\r\nHost: test\r\n\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut response = Vec::new();
    loop {
        let text = String::from_utf8_lossy(&response).into_owned();
        if let Some((head, body)) = text.split_once("\r\n\r\n") {
            let length = head
                .lines()
                .find_map(|l| l.strip_prefix("content-length: "))
                .unwrap();
            if body.len() == length.parse::<usize>().unwrap() {
                return body.to_string();
            }
        }
        assert_ne!(stream.read_buf(&mut response).await.unwrap(), 0, "{text}");
    }
}

/// Each request is a scope of its own, whichever of the two ways it is written: its SQL runs on one connection, which goes
/// back when the request ends by success, a failure or a panic, and the next request on the same TCP connection has a scope
/// of its own. The pool has one connection.
// @verifies REQ-1, REQ-2-01, FR-006-01, FR-006-02, FR-005-01, FR-005-05
#[test]
fn each_request_is_a_scope_by_the_layer_and_by_hand_postgres() {
    common::require_live_db(GATE);
    let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    let rt = runtime();
    configure(ConfigDialect::Postgres, 1);
    let layered = Router::new()
        .route("/{how}", get(by_the_layer))
        .layer(LiteDBModelLayer::new());
    let plain = Router::new()
        .route("/none", get(by_none))
        .route("/hand/{how}", get(by_hand));
    for (app, root) in [(layered, "/"), (plain.clone(), "/hand/")] {
        let addr = rt.block_on(serve_app(app));
        let mut stream = rt.block_on(TcpStream::connect(addr)).unwrap();
        for how in ["success", "success", "failure", "success"] {
            let body = rt.block_on(next_body(&mut stream, &format!("{root}{how}")));
            if how == "failure" {
                assert_eq!(body, "failed");
            } else {
                let pids = pids_of(&body);
                assert_eq!(pids, [pids[0]; 3], "one connection in {root}{how}");
            }
            assert!(pool_has_a_free_connection(), "after {root}{how}");
        }
        rt.block_on(async {
            let mut stream = send(addr, &format!("{root}panic")).await;
            let mut response = String::new();
            let _ = stream.read_to_string(&mut response).await;
            assert!(!response.starts_with("HTTP/1.1 200"), "{response}");
        });
        assert!(pool_has_a_free_connection(), "after {root}panic");
    }
    let addr = rt.block_on(serve_app(plain));
    let outside = rt.block_on(get_body(addr, "/none"));
    assert!(outside.contains("sql_outside_scope"), "{outside}");
    close_all_pools(); // no configuration is left for the next test
}

/// In a server with the layer, `Middleware::run` in a handler is part of the scope of the request: the same connection.
// @verifies REQ-4, FR-005-01
#[test]
fn a_scope_by_hand_inside_the_layer_is_that_of_the_request_postgres() {
    common::require_live_db(GATE);
    let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    let rt = runtime();
    configure(ConfigDialect::Postgres, 1);
    let app = Router::new()
        .route("/{how}", get(by_hand_twice))
        .layer(LiteDBModelLayer::new());
    let addr = rt.block_on(serve_app(app));
    let pids = pids_of(&rt.block_on(get_body(addr, "/success")));
    assert_eq!(pids, [pids[0]; 6]);
    assert!(pool_has_a_free_connection());
    close_all_pools();
}

/// Two calls of a request, each in `Middleware::run`.
// @implements REQ-4
async fn by_hand_twice(Path(how): Path<String>) -> String {
    let first = by_hand(Path(how.clone())).await;
    format!("{first},{}", by_hand(Path(how)).await)
}
