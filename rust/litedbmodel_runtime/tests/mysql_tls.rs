//! TLS and public key settings of MySQL, on the TLS server of docker-compose.tls.yml:
//!   bash test/fixtures/tls/gen-certs.sh && docker compose -f docker-compose.tls.yml up -d --wait
//!   LITEDBMODEL_TX_ISOLATION=1 cargo test -p litedbmodel_runtime --features livedb --test mysql_tls
//!
//! Every test connects to that server at least once, so none passes without it.

#![cfg(feature = "livedb")]

mod common;

use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Mutex, PoisonError};

use litedbmodel_runtime::internal::ExecDdl;
use litedbmodel_runtime::internal::{execute_sql, WireValue};
use litedbmodel_runtime::{
    build_routing_config, mysql_pool_factory, ConfigDialect, ConnectionConfig, ConnectionSetup,
    DBConfig, DBConfigOptions, DBModel, Driver, MysqlDriver, MysqlOptions, MysqlSsl, PoolRole,
};

/// Held while the process's `SSL_CERT_FILE` names the test CA, and by a test that needs the system's roots without it.
// @implements CONF-2
static SYSTEM_ROOTS: Mutex<()> = Mutex::new(());

// @implements CONF-2
fn file(name: &str) -> String {
    format!(
        "{}/{name}",
        common::env("TEST_TLS_DIR", "/tmp/litedbmodel-tls")
    )
}

// @implements CONF-2
fn pem(name: &str) -> Vec<u8> {
    std::fs::read(file(name))
        .unwrap_or_else(|e| panic!("{name} (test/fixtures/tls/gen-certs.sh): {e}"))
}

// @implements CONF-2
fn port() -> u16 {
    common::env("TEST_TLS_MYSQL_PORT", "3308")
        .parse()
        .expect("TEST_TLS_MYSQL_PORT")
}

// @implements CONF-2
fn config(host: &str, port: u16, user: &str, mysql: Option<MysqlOptions>) -> ConnectionConfig {
    ConnectionConfig {
        driver: Some(ConfigDialect::Mysql),
        host: Some(host.to_string()),
        port: Some(port),
        database: Some("testdb".to_string()),
        user: Some(user.to_string()),
        password: Some("testpass".to_string()),
        connect_timeout_millis: Some(10_000),
        mysql,
        ..ConnectionConfig::default()
    }
}

/// The TLS cipher of the connection `driver` reads on; empty when it is plain.
// @implements CONF-2
fn cipher_of(driver: &dyn Driver) -> String {
    let rows = driver
        .prepare("SHOW SESSION STATUS LIKE 'Ssl_cipher'")
        .all(&[])
        .expect("status");
    let WireValue::Row(row) = &rows[0] else {
        panic!("not a row")
    };
    match &row.entries[1].1 {
        WireValue::Str(s) => s.to_string(),
        _ => panic!("Ssl_cipher is not text"),
    }
}

/// Builds the pool [`DBModel::set_config`] would for `config`, which connects once, and reads the cipher.
// @implements CONF-2
fn connect(config: ConnectionConfig) -> Result<String, String> {
    let built = mysql_pool_factory()(&config.resolve(), PoolRole::Reader).map_err(|e| e.message)?;
    Ok(cipher_of(built.pool.as_ref()))
}

/// An empty `failure` expects a connection; else the error has to hold it, and neither a password nor a key.
// @implements CONF-2
fn expect_connect(label: &str, config: ConnectionConfig, failure: &str) {
    match connect(config) {
        Ok(_) => assert!(
            failure.is_empty(),
            "{label}: connected, want a failure with {failure:?}"
        ),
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

// @implements CONF-2
fn ssl(ssl: MysqlSsl) -> Option<MysqlOptions> {
    Some(MysqlOptions {
        ssl: Some(ssl),
        ..MysqlOptions::default()
    })
}

// @implements CONF-2
fn trusting(ca: &str) -> MysqlSsl {
    MysqlSsl {
        ca: Some(pem(ca)),
        ..MysqlSsl::default()
    }
}

/// A server that offers no TLS: returns its port, and what the client sent it after the greeting.
// @implements CONF-2
fn server_without_tls() -> (u16, std::thread::JoinHandle<Vec<u8>>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
    let port = listener.local_addr().expect("address").port();
    let serve = std::thread::spawn(move || {
        // CLIENT_LONG_PASSWORD, CONNECT_WITH_DB, PROTOCOL_41, TRANSACTIONS, SECURE_CONNECTION, PLUGIN_AUTH;
        // no CLIENT_SSL.
        let capabilities: u32 = 0x1 | 0x8 | 0x200 | 0x2000 | 0x8000 | 0x80000;
        let mut body = b"\x0a8.0.0\0".to_vec();
        body.extend_from_slice(&1u32.to_le_bytes());
        body.extend_from_slice(b"aaaaaaaa\0");
        body.extend_from_slice(&(capabilities as u16).to_le_bytes());
        body.push(255);
        body.extend_from_slice(&2u16.to_le_bytes());
        body.extend_from_slice(&((capabilities >> 16) as u16).to_le_bytes());
        body.push(21);
        body.extend_from_slice(&[0; 10]);
        body.extend_from_slice(b"bbbbbbbbbbbb\0caching_sha2_password\0");
        let mut packet = (body.len() as u32).to_le_bytes();
        packet[3] = 0; // the sequence number
        let (mut client, _) = listener.accept().expect("accept");
        client.write_all(&packet).expect("header");
        client.write_all(&body).expect("greeting");
        client
            .set_read_timeout(Some(std::time::Duration::from_secs(10)))
            .expect("timeout");
        let mut received = Vec::new();
        let _ = client.read_to_end(&mut received);
        received
    });
    (port, serve)
}

// @verifies CONF-2-1, CONF-2-01, CONF-2-02, FR-020-01, CONF-8
// @verifies FR-020-02
#[test]
fn mysql_tls_checks_the_certificate() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let port = port();
    let tls = |host: &str, settings: MysqlSsl| config(host, port, "tlsuser", ssl(settings));

    assert_ne!(
        connect(tls("127.0.0.1", trusting("ca.pem"))).expect("the server's CA"),
        ""
    );
    expect_connect(
        "another CA",
        tls("127.0.0.1", trusting("other-ca.pem")),
        "certificate",
    );
    expect_connect(
        "the system's roots",
        tls("127.0.0.1", MysqlSsl::default()),
        "certificate",
    );
    expect_connect(
        "a name the certificate does not hold",
        tls("127.0.0.2", trusting("ca.pem")),
        "certificate",
    );
    expect_connect(
        "nothing checked",
        tls(
            "127.0.0.2",
            MysqlSsl {
                reject_unauthorized: Some(false),
                ..trusting("other-ca.pem")
            },
        ),
        "",
    );
    expect_connect(
        "no TLS, an account that requires it",
        config("127.0.0.1", port, "tlsuser", None),
        "Access denied",
    );
    expect_connect(
        "a CA that is a path",
        tls(
            "127.0.0.1",
            MysqlSsl {
                ca: Some(file("ca.pem").into_bytes()),
                ..MysqlSsl::default()
            },
        ),
        "`ssl.ca` is not PEM certificates",
    );

    // Without the name check the certificate is still checked, against the system's roots alone.
    let unnamed = MysqlSsl {
        verify_identity: Some(false),
        ..MysqlSsl::default()
    };
    expect_connect(
        "the name not checked, the system's roots",
        tls("127.0.0.2", unnamed.clone()),
        "certificate",
    );
    for ca in ["ca.pem", "other-ca.pem"] {
        expect_connect(
            "the name not checked with a CA",
            tls(
                "127.0.0.2",
                MysqlSsl {
                    ca: Some(pem(ca)),
                    ..unnamed.clone()
                },
            ),
            "verify_identity",
        );
    }
    // The system's roots, as rustls reads them, now hold the server's CA and nothing else.
    let roots = SYSTEM_ROOTS.lock().unwrap_or_else(PoisonError::into_inner);
    std::env::set_var("SSL_CERT_FILE", file("ca.pem"));
    expect_connect(
        "its CA in the system's roots",
        tls("127.0.0.1", MysqlSsl::default()),
        "",
    );
    expect_connect(
        "its CA in the system's roots, another name",
        tls("127.0.0.2", MysqlSsl::default()),
        "certificate",
    );
    expect_connect("the name not checked", tls("127.0.0.2", unnamed), "");
    std::env::remove_var("SSL_CERT_FILE");
    drop(roots);

    let (plain_port, served) = server_without_tls();
    expect_connect(
        "TLS asked of a server without it",
        config("127.0.0.1", plain_port, "tlsuser", ssl(trusting("ca.pem"))),
        "server does not support TLS",
    );
    assert_eq!(served.join().expect("server"), Vec::<u8>::new());

    let set_config = |ca: &str| {
        DBModel::set_config(
            DBConfig {
                driver: Some(ConfigDialect::Mysql),
                host: Some("127.0.0.1".to_string()),
                port: Some(port),
                database: "testdb".to_string(),
                user: Some("tlsuser".to_string()),
                password: Some("testpass".to_string()),
                mysql: ssl(trusting(ca)),
                ..DBConfig::default()
            },
            DBConfigOptions::default(),
        )
    };
    set_config("ca.pem").expect("set_config with the server's CA");
    let refused = set_config("other-ca.pem").expect_err("set_config with another CA");
    assert!(
        refused.message.contains("certificate"),
        "{}",
        refused.message
    );

    // A writer takes what `writer_config` leaves out from the database's config: the host, the port, the user, the
    // password and the TLS settings.
    DBModel::set_config(
        DBConfig {
            driver: Some(ConfigDialect::Mysql),
            host: Some("127.0.0.1".to_string()),
            port: Some(port),
            database: "testdb".to_string(),
            user: Some("tlsuser".to_string()),
            password: Some("testpass".to_string()),
            mysql: ssl(trusting("ca.pem")),
            ..DBConfig::default()
        },
        DBConfigOptions {
            writer_config: Some(DBConfig {
                database: "testdb".to_string(),
                ..DBConfig::default()
            }),
            ..DBConfigOptions::default()
        },
    )
    .expect("set_config with a writer_config that names the database alone");
    let rows = DBModel::with_writer(|| {
        execute_sql(
            "SHOW SESSION STATUS LIKE 'Ssl_cipher'",
            vec![],
            "",
            "",
            0,
            0,
            None,
        )
    })
    .expect("with_writer")
    .unwrap_or_else(|e| panic!("the writer: {}", e.message));
    let WireValue::Row(row) = &rows[0] else {
        panic!("not a row")
    };
    assert!(matches!(&row.entries[1].1, WireValue::Str(cipher) if !cipher.is_empty()));
}

// @verifies CONF-2-1, CONF-2-01
#[test]
fn mysql_tls_client_certificate() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let port = port();
    let certuser = |settings: MysqlSsl| config("127.0.0.1", port, "certuser", ssl(settings));
    let with = MysqlSsl {
        cert: Some(pem("client.pem")),
        key: Some(pem("client.key")),
        ..trusting("ca.pem")
    };

    expect_connect("with the client certificate", certuser(with.clone()), "");
    expect_connect("without it", certuser(trusting("ca.pem")), "Access denied");
    expect_connect(
        "a certificate without its key",
        certuser(MysqlSsl {
            key: None,
            ..with.clone()
        }),
        "must be given together",
    );
    expect_connect(
        "a key without its certificate",
        certuser(MysqlSsl {
            cert: None,
            ..with.clone()
        }),
        "must be given together",
    );
    expect_connect(
        "another key",
        certuser(MysqlSsl {
            key: Some(pem("server.key")),
            ..with.clone()
        }),
        "mysql connect",
    );
    let key = with.key.clone().expect("a key");
    let shown = format!("{:?}", certuser(with.clone()).resolve());
    let bytes = format!("{key:?}");
    assert!(
        !shown.contains(bytes.trim_matches(|c| c == '[' || c == ']')),
        "{shown}"
    );

    // A certificate or key that does not load: the failure is one fixed text, which holds nothing of them.
    let text = String::from_utf8(key).expect("a PEM text");
    let body = &text.lines().nth(1).expect("the first line of the key")[..16];
    let body_bytes = format!("{:?}", body.as_bytes());
    let body_bytes = body_bytes.trim_matches(|c| c == '[' || c == ']');
    let fixed = "the TLS material cannot be loaded (`ssl.ca`, `ssl.cert` and `ssl.key` are PEM, and the key is the certificate's)";
    let check = |label: &str, failure: Result<String, String>| {
        let e = failure.expect_err(label);
        assert!(
            e.starts_with("mysql connect: ") && e.ends_with(fixed),
            "{label}: {e}"
        );
        assert!(!e.contains(body) && !e.contains(body_bytes), "{label}: {e}");
    };
    let one_line = text.trim_end().replace('\n', " ");
    let unreadable = [
        ("newlines written as \\n", text.replace('\n', "\\n")),
        ("newlines as spaces", one_line.clone()),
        ("a dash short", one_line[..one_line.len() - 1].to_string()),
    ];
    for (label, broken) in &unreadable {
        let broken = Some(broken.clone().into_bytes());
        let as_key = MysqlSsl {
            key: broken.clone(),
            ..with.clone()
        };
        check(label, connect(certuser(as_key)));
        let as_cert = MysqlSsl {
            cert: broken,
            ..with.clone()
        };
        check(label, connect(certuser(as_cert)));
    }
    let key_as_cert = MysqlSsl {
        cert: with.key.clone(),
        ..with.clone()
    };
    check("the key as the certificate", connect(certuser(key_as_cert)));

    // The same of a key file that a URL names.
    let path = std::env::temp_dir().join(format!("litedbmodel-tls-{}.key", std::process::id()));
    std::fs::write(&path, &unreadable[0].1).expect("write the key file");
    let url = format!(
        "mysql://certuser:testpass@127.0.0.1:{port}/testdb?ssl-mode=verify_identity&ssl-ca={}&ssl-cert={}&ssl-key={}",
        file("ca.pem"),
        file("client.pem"),
        path.display()
    );
    let refused = MysqlDriver::connect(&url)
        .map(|driver| cipher_of(&driver))
        .map_err(|e| e.message);
    std::fs::remove_file(&path).expect("remove the key file");
    check("a key file of a URL", refused);
}

// @verifies CONF-2-1
#[test]
fn mysql_server_public_key_and_retrieval() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let port = port();
    let admin = MysqlDriver::connect(&format!(
        "mysql://pkuser:testpass@127.0.0.1:{port}/testdb?ssl-mode=required"
    ))
    .expect("admin");
    // The server then exchanges the password again instead of answering from its cache.
    let flush = || {
        admin
            .exec_ddl(&["FLUSH PRIVILEGES".to_string()])
            .expect("flush")
    };
    let pkuser = |options: MysqlOptions| config("127.0.0.1", port, "pkuser", Some(options));

    for (label, allow_public_key_retrieval) in
        [("nothing said", None), ("retrieval allowed", Some(true))]
    {
        flush();
        let cipher = connect(pkuser(MysqlOptions {
            allow_public_key_retrieval,
            ..MysqlOptions::default()
        }))
        .unwrap_or_else(|e| panic!("{label}: {e}"));
        assert_eq!(cipher, "", "{label}");
    }
    flush();
    expect_connect(
        "retrieval refused without TLS",
        pkuser(MysqlOptions {
            allow_public_key_retrieval: Some(false),
            ..MysqlOptions::default()
        }),
        "allow_public_key_retrieval",
    );
    for key in [pem("server-public.pem"), Vec::new()] {
        expect_connect(
            "the server's public key",
            pkuser(MysqlOptions {
                server_public_key: Some(key.clone()),
                ..MysqlOptions::default()
            }),
            "server_public_key",
        );
        expect_connect(
            "the server's public key over TLS",
            pkuser(MysqlOptions {
                ssl: Some(trusting("ca.pem")),
                server_public_key: Some(key),
                ..MysqlOptions::default()
            }),
            "server_public_key",
        );
    }
    flush();
    expect_connect(
        "retrieval refused over TLS",
        pkuser(MysqlOptions {
            ssl: Some(trusting("ca.pem")),
            allow_public_key_retrieval: Some(false),
            ..MysqlOptions::default()
        }),
        "",
    );
}

// @verifies CONF-2-1
#[test]
fn mysql_without_ssl_stays_plain() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let port = port();
    // The server offers TLS: a connection that asks for none is plain.
    for options in [None, Some(MysqlOptions::default())] {
        let cipher = connect(config("127.0.0.1", port, "pkuser", options)).expect("plain");
        assert_eq!(cipher, "");
    }
    let url = |query: &str| {
        let url = format!("mysql://pkuser:testpass@127.0.0.1:{port}/testdb{query}");
        MysqlDriver::connect(&url)
            .map(|driver| cipher_of(&driver))
            .map_err(|e| e.message)
    };
    assert_eq!(url("").expect("a URL without ssl-mode"), "");
    assert_eq!(url("?ssl-mode=preferred").expect("preferred"), "");
    assert_ne!(url("?ssl-mode=required").expect("required"), "");
    let ca = file("ca.pem");
    assert_ne!(
        url(&format!("?ssl-mode=verify_identity&ssl-ca={ca}")).expect("verify_identity"),
        ""
    );
    let refused = url(&format!("?ssl-mode=verify_ca&ssl-ca={ca}")).expect_err("verify_ca");
    assert!(refused.contains("verify_identity"), "{refused}");
}

/// The names of the fields of a settings type. A field added to the type stops this compiling until it is named.
// @implements CONF-2
macro_rules! fields {
    ($settings:ident { $($field:ident),* }) => {{
        let $settings { $($field: _),* } = $settings::default();
        [$(stringify!($field)),*]
    }};
}

/// Each field of `MysqlOptions` and `MysqlSsl`: on a database that is not MySQL it fails before anything opens; on
/// MySQL the connection with it ends otherwise than the one without it, so it takes effect or fails.
// @verifies FR-020-03
#[test]
fn mysql_no_tls_setting_is_ignored() {
    common::require_live_db("LITEDBMODEL_TX_ISOLATION");
    let _roots = SYSTEM_ROOTS.lock().unwrap_or_else(PoisonError::into_inner);
    let port = port();
    let none = MysqlOptions::default;
    let tls = |settings: MysqlSsl| MysqlOptions {
        ssl: Some(settings),
        ..MysqlOptions::default()
    };
    let trusted = || tls(trusting("ca.pem"));
    let no = Some(false);
    // field, user, host, the settings without it, how that ends, the settings with it, how that ends ("": connected)
    let cases = [
        (
            "ssl",
            "tlsuser",
            "127.0.0.1",
            none(),
            "Access denied",
            trusted(),
            "",
        ),
        (
            "ca",
            "tlsuser",
            "127.0.0.1",
            tls(MysqlSsl::default()),
            "certificate",
            trusted(),
            "",
        ),
        (
            "cert",
            "tlsuser",
            "127.0.0.1",
            trusted(),
            "",
            tls(MysqlSsl {
                cert: Some(pem("client.pem")),
                ..trusting("ca.pem")
            }),
            "must be given together",
        ),
        (
            "cert",
            "certuser",
            "127.0.0.1",
            trusted(),
            "Access denied",
            tls(MysqlSsl {
                cert: Some(pem("client.pem")),
                key: Some(pem("client.key")),
                ..trusting("ca.pem")
            }),
            "",
        ),
        (
            "key",
            "tlsuser",
            "127.0.0.1",
            trusted(),
            "",
            tls(MysqlSsl {
                key: Some(pem("client.key")),
                ..trusting("ca.pem")
            }),
            "must be given together",
        ),
        (
            "reject_unauthorized",
            "tlsuser",
            "127.0.0.1",
            tls(trusting("other-ca.pem")),
            "certificate",
            tls(MysqlSsl {
                reject_unauthorized: no,
                ..trusting("other-ca.pem")
            }),
            "",
        ),
        (
            "verify_identity",
            "tlsuser",
            "127.0.0.2",
            trusted(),
            "certificate",
            tls(MysqlSsl {
                verify_identity: no,
                ..trusting("ca.pem")
            }),
            "verify_identity",
        ),
        (
            "server_public_key",
            "pkuser",
            "127.0.0.1",
            none(),
            "",
            MysqlOptions {
                server_public_key: Some(pem("other-public.pem")),
                ..MysqlOptions::default()
            },
            "server_public_key",
        ),
        (
            "allow_public_key_retrieval",
            "pkuser",
            "127.0.0.1",
            none(),
            "",
            MysqlOptions {
                allow_public_key_retrieval: no,
                ..MysqlOptions::default()
            },
            "allow_public_key_retrieval",
        ),
    ];

    let mut fields = fields!(MysqlOptions {
        ssl,
        server_public_key,
        allow_public_key_retrieval
    })
    .to_vec();
    fields.extend(fields!(MysqlSsl {
        ca,
        cert,
        key,
        reject_unauthorized,
        verify_identity
    }));
    let mut covered: Vec<&str> = cases.iter().map(|case| case.0).collect();
    fields.sort_unstable();
    covered.sort_unstable();
    covered.dedup();
    assert_eq!(covered, fields);

    for (field, user, host, without, ends_without, settings, ends_with) in cases {
        for (driver, name) in [
            (ConfigDialect::Postgres, "postgres"),
            (ConfigDialect::Sqlite, "sqlite"),
        ] {
            let other = DBConfig {
                driver: Some(driver),
                host: Some("127.0.0.1".to_string()),
                port: Some(1),
                database: "/nonexistent/db".to_string(),
                ..DBConfig::default()
            };
            let direct = DBConfig {
                mysql: Some(settings.clone()),
                ..other.clone()
            };
            let writer = DBConfigOptions {
                writer_config: Some(DBConfig {
                    mysql: Some(settings.clone()),
                    ..DBConfig::default()
                }),
                ..DBConfigOptions::default()
            };
            let want = format!("apply to MySQL only (driver {name})");
            let low_level = build_routing_config(vec![ConnectionSetup {
                name: None,
                config: ConnectionConfig {
                    driver: Some(driver),
                    mysql: Some(settings.clone()),
                    ..ConnectionConfig::default()
                },
                pool_factory: &|_, _| panic!("{field} on {name}: a pool is built"),
                separate_writer: false,
            }]);
            let refused = low_level.err().expect(field);
            assert!(
                refused.message.contains(&want),
                "{field} on {name}: {}",
                refused.message
            );
            for (database, options) in [(direct, DBConfigOptions::default()), (other, writer)] {
                let refused = DBModel::set_config(database, options).expect_err(field);
                assert!(
                    refused.message.contains(&want),
                    "{field} on {name}: {}",
                    refused.message
                );
            }
        }
        expect_connect(
            &format!("without {field}"),
            config(host, port, user, Some(without)),
            ends_without,
        );
        expect_connect(
            &format!("with {field}"),
            config(host, port, user, Some(settings)),
            ends_with,
        );
    }
}
