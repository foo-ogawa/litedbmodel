//! `postgres.ssl` on the TLS-only PostgreSQL server of docker-compose.tls.yml:
//!   bash test/fixtures/tls/gen-certs.sh && docker compose -f docker-compose.tls.yml up -d --wait
//!   LITEDBMODEL_TX_ISOLATION=1 cargo test -p litedbmodel_runtime --features livedb --test postgres_ssl
//!
//! The server's certificate holds localhost and 127.0.0.1, not 127.0.0.2. Every test connects to that server at least
//! once, so none passes without it.

#![cfg(feature = "livedb")]

mod common;

use litedbmodel_runtime::internal::{execute_sql, WireValue};
use litedbmodel_runtime::{
    pg_pool_factory, ConnectionConfig, DBConfig, DBConfigOptions, DBModel, PoolRole,
    PostgresDriver, PostgresOptions, PostgresSsl,
};

/// `true -` over TLS without a client certificate; the certificate's name follows `true` with one.
const SESSION: &str =
    "SELECT ssl::text || ' ' || coalesce(client_dn, '-') AS s FROM pg_stat_ssl WHERE pid = pg_backend_pid()";
/// What a failure of a pool says: tokio-postgres names the step, not its cause.
const HANDSHAKE: &str = "error performing TLS handshake";
/// The server answered with an error: here, that `pg_hba.conf` has no entry for a connection without TLS.
const REFUSED: &str = "db error";

// @implements CONF-5
fn file(name: &str) -> String {
    format!(
        "{}/{name}",
        common::env("TEST_TLS_DIR", "/tmp/litedbmodel-tls")
    )
}

// @implements CONF-5
fn pem(name: &str) -> Vec<u8> {
    std::fs::read(file(name))
        .unwrap_or_else(|e| panic!("{name} (test/fixtures/tls/gen-certs.sh): {e}"))
}

// @implements CONF-5
fn port() -> u16 {
    common::env("TEST_TLS_PG_PORT", "5434")
        .parse()
        .expect("TEST_TLS_PG_PORT")
}

// @implements CONF-5
fn config(host: &str, ssl: Option<PostgresSsl>) -> ConnectionConfig {
    ConnectionConfig {
        host: Some(host.to_string()),
        port: Some(port()),
        database: Some("postgres".to_string()),
        user: Some("testuser".to_string()),
        password: Some("testpass".to_string()),
        connect_timeout_millis: Some(10_000),
        postgres: ssl.map(|ssl| PostgresOptions { ssl: Some(ssl) }),
        ..ConnectionConfig::default()
    }
}

// @implements CONF-5
fn text(rows: Vec<WireValue>) -> String {
    let Some(WireValue::Row(row)) = rows.first() else {
        panic!("not a row")
    };
    match &row.entries[0].1 {
        WireValue::Str(s) => s.to_string(),
        _ => panic!("not text"),
    }
}

/// The session of a connection of the pool [`DBModel::set_config`] would build for `config`.
// @implements CONF-5
fn connect(config: ConnectionConfig) -> Result<String, String> {
    let built = pg_pool_factory()(&config.resolve(), PoolRole::Reader).map_err(|e| e.message)?;
    let rows = built
        .pool
        .prepare(SESSION)
        .all(&[])
        .map_err(|e| e.message)?;
    Ok(text(rows))
}

/// An empty `failure` expects a connection over TLS; else the error has to hold it, and neither a password nor a key.
// @implements CONF-5
fn expect_connect(label: &str, config: ConnectionConfig, failure: &str) {
    match connect(config) {
        Ok(session) => {
            assert!(
                failure.is_empty(),
                "{label}: connected, want a failure with {failure:?}"
            );
            assert_eq!(session, "true -", "{label}");
        }
        Err(e) => {
            assert!(!failure.is_empty(), "{label}: {e}");
            assert!(
                e.contains(failure),
                "{label}: {e}, want a failure with {failure:?}"
            );
            assert!(
                !e.contains("testpass") && !e.contains("PRIVATE KEY"),
                "{label}: {e}"
            );
        }
    }
}

// @implements CONF-5
fn trusting(ca: &str) -> PostgresSsl {
    PostgresSsl {
        ca: Some(pem(ca)),
        ..PostgresSsl::default()
    }
}

// @verifies CONF-5-01
#[test]
fn rust_postgres_ssl_connects_over_tls_only() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    expect_connect(
        "a host name",
        config("localhost", Some(trusting("ca.pem"))),
        "",
    );
    expect_connect(
        "an IP address",
        config("127.0.0.1", Some(trusting("ca.pem"))),
        "",
    );
    let with_client = PostgresSsl {
        cert: Some(pem("client.pem")),
        key: Some(pem("client.key")),
        ..trusting("ca.pem")
    };
    assert_eq!(
        connect(config("127.0.0.1", Some(with_client))),
        Ok("true /CN=testclient".to_string())
    );
    // The database of the other tests, which has no TLS.
    let plain = ConnectionConfig {
        port: Some(common::env("TEST_DB_PORT", "5433").parse().expect("port")),
        database: Some("testdb".to_string()),
        ..config("127.0.0.1", Some(trusting("ca.pem")))
    };
    expect_connect("a server without TLS", plain, HANDSHAKE);
    // Material that cannot be loaded fails the pool, with a text that holds nothing of it.
    let swapped = PostgresSsl {
        cert: Some(pem("client.pem")),
        key: Some(pem("client.pem")),
        ..trusting("ca.pem")
    };
    expect_connect(
        "a key that is not one",
        config("127.0.0.1", Some(swapped)),
        "the TLS material cannot be loaded",
    );
}

// The one test that sets SSL_CERT_FILE, and the only one of this file that reads the system's roots.
// @verifies CONF-5-02
#[test]
fn rust_postgres_ssl_checks_the_certificate_and_the_name() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    expect_connect(
        "another CA",
        config("127.0.0.1", Some(trusting("other-ca.pem"))),
        HANDSHAKE,
    );
    expect_connect(
        "a name the certificate does not hold",
        config("127.0.0.2", Some(trusting("ca.pem"))),
        HANDSHAKE,
    );
    expect_connect(
        "the system's roots",
        config("127.0.0.1", Some(PostgresSsl::default())),
        HANDSHAKE,
    );
    std::env::set_var("SSL_CERT_FILE", file("ca.pem"));
    expect_connect(
        "the roots of the environment",
        config("127.0.0.1", Some(PostgresSsl::default())),
        "",
    );
    expect_connect(
        "the roots of the environment, another name",
        config("127.0.0.2", Some(PostgresSsl::default())),
        HANDSHAKE,
    );
    std::env::remove_var("SSL_CERT_FILE");
}

#[test]
fn rust_postgres_ssl_only_false_turns_a_check_off() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let nothing = PostgresSsl {
        reject_unauthorized: Some(false),
        ..trusting("other-ca.pem")
    };
    expect_connect("nothing checked", config("127.0.0.2", Some(nothing)), "");
    let unnamed = PostgresSsl {
        verify_identity: Some(false),
        ..trusting("ca.pem")
    };
    expect_connect(
        "the name not checked",
        config("127.0.0.2", Some(unnamed)),
        "",
    );
    let other = PostgresSsl {
        verify_identity: Some(false),
        ..trusting("other-ca.pem")
    };
    expect_connect(
        "another CA, the name not checked",
        config("127.0.0.1", Some(other)),
        HANDSHAKE,
    );
}

// Rust reads no variable: `PGSSLMODE` changes nothing with a setting or without one.
// @verifies CONF-5-03
#[test]
fn rust_postgres_ssl_comes_before_the_environment() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    for mode in ["disable", "require"] {
        std::env::set_var("PGSSLMODE", mode);
        expect_connect(
            "the setting",
            config("127.0.0.1", Some(trusting("ca.pem"))),
            "",
        );
        expect_connect("without a setting", config("127.0.0.1", None), REFUSED);
    }
    std::env::remove_var("PGSSLMODE");
    // A conn string is as before: its `sslmode=require` fails, as there is no TLS connector for it.
    let conn = format!(
        "host=127.0.0.1 port={} user=testuser password=testpass dbname=postgres sslmode=require",
        port()
    );
    let driver = PostgresDriver::connect(&conn).expect("a pool connects later");
    let error = litedbmodel_runtime::Driver::prepare(&driver, SESSION)
        .all(&[])
        .expect_err("no TLS connector")
        .message;
    assert!(error.contains("TLS"), "{error}");
}

#[test]
fn rust_postgres_ssl_writer_config_takes_it() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let database = DBConfig {
        host: Some("localhost".to_string()),
        port: Some(port()),
        database: "postgres".to_string(),
        user: Some("testuser".to_string()),
        password: Some("testpass".to_string()),
        postgres: Some(PostgresOptions {
            ssl: Some(trusting("ca.pem")),
        }),
        ..DBConfig::default()
    };
    let written = |writer: DBConfig| {
        DBModel::set_config(
            database.clone(),
            DBConfigOptions {
                writer_config: Some(writer),
                ..DBConfigOptions::default()
            },
        )
        .expect("set_config");
        common::scoped(|| {
            DBModel::with_writer(|| {
                execute_sql(SESSION, vec![], "", "", 0, 0, None)
                    .map(text)
                    .map_err(|e| e.message)
            })
            .expect("with_writer")
        })
    };
    let writer = DBConfig {
        host: Some("127.0.0.1".to_string()),
        ..DBConfig::default()
    };
    assert_eq!(written(writer.clone()), Ok("true -".to_string()));
    let own = DBConfig {
        postgres: Some(PostgresOptions {
            ssl: Some(trusting("other-ca.pem")),
        }),
        ..writer
    };
    let error = written(own).expect_err("the writer's own setting does not match");
    assert!(error.contains(HANDSHAKE), "{error}");
}
