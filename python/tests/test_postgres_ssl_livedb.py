"""``postgres.ssl`` on the TLS-only PostgreSQL server of docker-compose.tls.yml. The server's certificate holds
localhost and 127.0.0.1, not 127.0.0.2.

Gated behind LITEDBMODEL_LIVEDB=1 (the shared live-DB gate, ``livedb-gates.env``).
"""

from __future__ import annotations

import os
import shutil

import pytest
from leaf_rows import dicts

from litedbmodel_runtime import (
    DBModel,
    Middleware,
    PostgresDriver,
    PostgresOptions,
    PostgresSsl,
    close_all_pools,
    with_leaf_transport,
)
from litedbmodel_runtime import leaves

pytestmark = pytest.mark.skipif(os.environ.get("LITEDBMODEL_LIVEDB") != "1", reason="set LITEDBMODEL_LIVEDB=1 + docker up")

TLS_DIR = os.environ.get("TEST_TLS_DIR", "/tmp/litedbmodel-tls")
PORT = int(os.environ.get("TEST_TLS_PG_PORT", "5434"))
SESSION = "SELECT ssl, client_dn FROM pg_stat_ssl WHERE pid = pg_backend_pid()"
OVER_TLS = {"ssl": True, "client_dn": None}


def _file(name):
    return os.path.join(TLS_DIR, name)


@pytest.fixture(autouse=True)
def _environment(monkeypatch):
    for name in ("PGSSLMODE", "PGSSLROOTCERT", "PGSSLCERT", "PGSSLKEY", "SSL_CERT_FILE"):
        monkeypatch.delenv(name, raising=False)
    yield
    close_all_pools()


def _config(host, ssl=None, port=PORT, database="postgres"):
    config = {"driver": "postgres", "host": host, "port": port, "database": database, "user": "testuser", "password": "testpass"}
    if ssl is not None:
        config["postgres"] = {"ssl": ssl}
    return config


def _query():
    return dicts(leaves.execute_sql(SESSION, []))[0]


def _pool(host, ssl=None, **target):
    """A connection of ``DBModel.set_config``."""
    DBModel.set_config(_config(host, ssl, **target))
    try:
        return Middleware.run(_query)
    finally:
        close_all_pools()


def _driver(host, ssl=None):
    """A connection of ``PostgresDriver.connect``."""
    driver = PostgresDriver.connect(
        host=host, port=PORT, user="testuser", password="testpass", dbname="postgres",
        postgres=None if ssl is None else PostgresOptions(ssl=PostgresSsl(**ssl)),
    )
    try:
        return with_leaf_transport(driver, "postgres", _query)
    finally:
        driver.close()


CONNECT = [_pool, _driver]


# @verifies CONF-5-01
@pytest.mark.parametrize("connect", CONNECT)
def test_python_postgres_ssl_connects_over_tls_only(connect, tmp_path):
    ca = {"ca": _file("ca.pem")}
    assert connect("localhost", ca) == OVER_TLS
    assert connect("127.0.0.1", ca) == OVER_TLS
    # libpq takes a key that only its owner reads.
    key = tmp_path / "client.key"
    shutil.copyfile(_file("client.key"), key)
    os.chmod(key, 0o600)
    assert connect("127.0.0.1", {**ca, "cert": _file("client.pem"), "key": str(key)})["client_dn"] == "/CN=testclient"


# @verifies CONF-5-01
def test_python_postgres_ssl_fails_on_a_server_without_tls():
    # The database of the other tests, which has no TLS.
    plain = int(os.environ.get("TEST_DB_PORT", "5433"))
    with pytest.raises(Exception, match="does not support SSL"):
        _pool("127.0.0.1", {"ca": _file("ca.pem")}, port=plain, database="testdb")


# @verifies CONF-5-02
@pytest.mark.parametrize("connect", CONNECT)
@pytest.mark.parametrize(
    "host, ssl, failure",
    [
        ("127.0.0.1", {"ca": "other-ca.pem"}, "certificate verify failed"),
        ("127.0.0.1", {}, "certificate verify failed"),  # without `ca`, the default CA file, which lacks the test CA
        ("127.0.0.2", {"ca": "ca.pem"}, "does not match host name"),
    ],
)
def test_python_postgres_ssl_checks_the_certificate_and_the_name(connect, host, ssl, failure):
    with pytest.raises(Exception, match=failure):
        connect(host, {name: _file(value) for name, value in ssl.items()})


def test_python_postgres_ssl_without_a_ca_checks_against_the_roots_of_the_environment(monkeypatch):
    monkeypatch.setenv("SSL_CERT_FILE", _file("ca.pem"))
    assert _pool("127.0.0.1", {}) == OVER_TLS
    assert _driver("127.0.0.1", {}) == OVER_TLS
    with pytest.raises(Exception, match="does not match host name"):
        _pool("127.0.0.2", {})
    assert _pool("127.0.0.2", {"verify_identity": False}) == OVER_TLS


@pytest.mark.parametrize("connect", CONNECT)
def test_python_postgres_ssl_without_a_ca_fails_without_a_default_ca_file(connect, monkeypatch, tmp_path):
    monkeypatch.setenv("SSL_CERT_FILE", str(tmp_path / "missing.pem"))
    # A directory of CA certificates does not do: libpq reads a file.
    monkeypatch.setenv("SSL_CERT_DIR", TLS_DIR)
    with pytest.raises(RuntimeError, match="no default CA file.*give `ca` in `postgres.ssl`"):
        connect("127.0.0.1", {})
    # A `ca`, or no check, needs no default CA file.
    assert connect("127.0.0.1", {"ca": _file("ca.pem")}) == OVER_TLS
    assert connect("127.0.0.1", {"reject_unauthorized": False}) == OVER_TLS


@pytest.mark.parametrize("root", ["PGSSLROOTCERT", "root.crt"])
def test_python_postgres_ssl_only_false_turns_a_check_off(monkeypatch, tmp_path, root):
    # libpq's own `require` checks the certificate when it finds a root file.
    if root == "PGSSLROOTCERT":
        monkeypatch.setenv("PGSSLROOTCERT", _file("other-ca.pem"))
    else:
        (tmp_path / ".postgresql").mkdir()
        shutil.copyfile(_file("other-ca.pem"), tmp_path / ".postgresql" / "root.crt")
        monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("PGSSLMODE", "require")
    with pytest.raises(Exception, match="certificate verify failed"):
        _pool("127.0.0.2")
    assert _pool("127.0.0.2", {"reject_unauthorized": False}) == OVER_TLS
    assert _pool("127.0.0.2", {"ca": _file("ca.pem"), "verify_identity": False}) == OVER_TLS
    with pytest.raises(Exception, match="certificate verify failed"):
        _pool("127.0.0.1", {"ca": _file("other-ca.pem"), "verify_identity": False})
    with pytest.raises(Exception, match="certificate verify failed"):
        _pool("127.0.0.1", {"ca": _file("other-ca.pem"), "reject_unauthorized": None})


# @verifies CONF-5-03
def test_python_postgres_ssl_comes_before_pgsslmode(monkeypatch):
    ca = {"ca": _file("ca.pem")}
    monkeypatch.setenv("PGSSLMODE", "disable")
    monkeypatch.setenv("PGSSLROOTCERT", _file("other-ca.pem"))
    assert _pool("127.0.0.1", ca) == OVER_TLS
    with pytest.raises(Exception, match="pg_hba.conf"):
        _pool("127.0.0.1")
    monkeypatch.setenv("PGSSLMODE", "verify-full")
    with pytest.raises(Exception, match="certificate verify failed"):
        _pool("127.0.0.1")
    monkeypatch.setenv("PGSSLROOTCERT", _file("ca.pem"))
    assert _pool("127.0.0.1") == OVER_TLS


def test_python_postgres_ssl_writer_config_takes_it(monkeypatch):
    monkeypatch.setenv("PGSSLMODE", "disable")

    def written(writer):
        DBModel.set_config(_config("localhost", {"ca": _file("ca.pem")}), writer_config=writer)
        try:
            return Middleware.run(lambda: DBModel.with_writer(_query))
        finally:
            close_all_pools()

    assert written({"host": "127.0.0.1"}) == OVER_TLS
    with pytest.raises(Exception, match="certificate verify failed"):
        written({"host": "127.0.0.1", "postgres": {"ssl": {"ca": _file("other-ca.pem")}}})


def test_python_postgres_ssl_unknown_key_fails():
    with pytest.raises(TypeError, match="verifyIdentity"):
        DBModel.set_config(_config("127.0.0.1", {"verifyIdentity": False}))
