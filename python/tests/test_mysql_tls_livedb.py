"""TLS and public key settings of MySQL, on the TLS server of docker-compose.tls.yml.

Gated behind LITEDBMODEL_LIVEDB=1 (the shared live-DB gate, ``livedb-gates.env``).
"""

from __future__ import annotations

import contextlib
import os
import socket
import ssl
import struct
import threading

import pytest
from leaf_rows import dicts

from litedbmodel_runtime import (
    ConnectionConfig,
    DBModel,
    MysqlDriver,
    MysqlOptions,
    MysqlSsl,
    mysql_pool_factory,
    with_leaf_transport,
)
from litedbmodel_runtime import leaves
from litedbmodel_runtime.connection_routing import ConnectionSetup, build_routing_config, resolve_connection_config
from litedbmodel_runtime.driver import mysql_security_kwargs

pytestmark = pytest.mark.skipif(os.environ.get("LITEDBMODEL_LIVEDB") != "1", reason="set LITEDBMODEL_LIVEDB=1 + docker up")

TLS_DIR = os.environ.get("TEST_TLS_DIR", "/tmp/litedbmodel-tls")
PORT = int(os.environ.get("TEST_TLS_MYSQL_PORT", "3308"))


def _file(name):
    return os.path.join(TLS_DIR, name)


def _connect_pool(host, user, options, port=PORT):
    """The pool ``DBModel.set_config`` would build, with one connection taken from it."""
    config = ConnectionConfig(
        driver="mysql", host=host, port=port, user=user, password="testpass", database="testdb", mysql=options
    )
    pool, close = mysql_pool_factory()(resolve_connection_config(config), "reader")
    try:
        pool.release(pool.acquire())
    finally:
        close()


def _connect_driver(host, user, options):
    driver = MysqlDriver.connect(
        host=host, port=PORT, user=user, password="testpass", dbname="testdb", mysql=options
    )
    try:
        with_leaf_transport(driver, "mysql", lambda: leaves.execute_sql("SELECT 1 AS one", []))
    finally:
        driver.close()


# @verifies CONF-2-01, CONF-2-02, FR-020-01
# @verifies FR-020-02
@pytest.mark.parametrize("connect", [_connect_pool, _connect_driver], ids=["mysql-pool", "mysql-driver"])
@pytest.mark.parametrize(
    "host, ssl, failure",
    [
        ("127.0.0.1", {"ca": "ca.pem"}, None),
        ("127.0.0.1", {"ca": "other-ca.pem"}, "(?i)certificate"),
        ("127.0.0.1", {}, "(?i)certificate"),
        ("127.0.0.2", {"ca": "ca.pem"}, "(?i)certificate"),
        ("127.0.0.2", {"ca": "ca.pem", "verify_identity": False}, None),
        ("127.0.0.1", {"ca": "other-ca.pem", "verify_identity": False}, "(?i)certificate"),
        ("127.0.0.2", {"ca": "other-ca.pem", "reject_unauthorized": False}, None),
    ],
)
def test_tls_checks_the_certificate(connect, host, ssl, failure):
    if "ca" in ssl:
        ssl = {**ssl, "ca": _file(ssl["ca"])}
    options = MysqlOptions(ssl=MysqlSsl(**ssl))
    if failure is None:
        connect(host, "tlsuser", options)
    else:
        with pytest.raises(Exception, match=failure):
            connect(host, "tlsuser", options)


def _greeting():
    """A MySQL server greeting that offers TLS and ``caching_sha2_password``."""
    capabilities = 0x1 | 0x8 | 0x200 | 0x800 | 0x2000 | 0x8000 | 0x80000
    body = (
        b"\x0a8.0.0\x00" + struct.pack("<I", 1) + b"a" * 8 + b"\x00"
        + struct.pack("<HBHHB", capabilities & 0xFFFF, 255, 2, capabilities >> 16, 21)
        + b"\x00" * 10 + b"b" * 12 + b"\x00" + b"caching_sha2_password\x00"
    )
    return struct.pack("<I", len(body))[:3] + b"\x00" + body


@contextlib.contextmanager
def _rogue_server():
    """A server that is not ours: it offers TLS with a self-signed certificate. Yields its port and what a
    client sent it inside TLS."""
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(_file("rogue.pem"), _file("rogue.key"))
    listener = socket.create_server(("0.0.0.0", 0))
    listener.settimeout(10)
    received = []

    def serve():
        try:
            connection, _ = listener.accept()
            with connection:
                connection.sendall(_greeting())
                connection.recv(36, socket.MSG_WAITALL)  # the SSLRequest packet
                with context.wrap_socket(connection, server_side=True) as tls:
                    received.append(tls.recv(65536))
        except OSError:  # the client gave up on the certificate
            pass

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    try:
        yield listener.getsockname()[1], received
    finally:
        thread.join(15)
        listener.close()


# @verifies CONF-2-1
@pytest.mark.parametrize(
    "host, ssl_fields, goes_on",
    [
        ("127.0.0.1", {"ca": "rogue.pem"}, True),
        ("127.0.0.1", {"ca": "ca.pem"}, False),
        ("127.0.0.1", {"ca": "ca.pem", "reject_unauthorized": None}, False),
        ("127.0.0.1", {"ca": "ca.pem", "reject_unauthorized": ""}, False),
        ("127.0.0.1", {"ca": "ca.pem", "reject_unauthorized": False}, True),
        ("127.0.0.2", {"ca": "rogue.pem"}, False),
        ("127.0.0.2", {"ca": "rogue.pem", "verify_identity": None}, False),
        ("127.0.0.2", {"ca": "rogue.pem", "verify_identity": ""}, False),
        ("127.0.0.2", {"ca": "rogue.pem", "verify_identity": False}, True),
    ],
)
def test_only_false_turns_a_check_off(host, ssl_fields, goes_on):
    ssl_fields = {**ssl_fields, "ca": _file(ssl_fields["ca"])}
    with _rogue_server() as (port, received):
        with pytest.raises(Exception):  # the rogue server answers no login
            _connect_pool(host, "tlsuser", MysqlOptions(ssl=MysqlSsl(**ssl_fields)), port=port)
    assert any(received) is goes_on


# @verifies CONF-2, CONF-2-1
@pytest.mark.parametrize("retrieval", [None, False])
def test_an_empty_server_public_key_is_refused(retrieval):
    options = MysqlOptions(server_public_key="", allow_public_key_retrieval=retrieval)
    with pytest.raises(ValueError, match="server_public_key"):
        mysql_security_kwargs(options)


# @verifies CONF-2-01
def test_tls_client_certificate():
    ssl = MysqlSsl(ca=_file("ca.pem"), cert=_file("client.pem"), key=_file("client.key"))
    _connect_pool("127.0.0.1", "certuser", MysqlOptions(ssl=ssl))
    with pytest.raises(Exception, match="Access denied"):
        _connect_pool("127.0.0.1", "certuser", MysqlOptions(ssl=MysqlSsl(ca=_file("ca.pem"))))


# @verifies CONF-2
def test_a_server_public_key_without_tls_turns_tls_off():
    # The exchange itself needs the `cryptography` package, which this package does not require.
    assert mysql_security_kwargs(MysqlOptions(server_public_key="PEM")) == {
        "server_public_key": b"PEM",
        "ssl_disabled": True,
    }


# @verifies CONF-2-1
def test_public_key_retrieval_is_refused_only_where_it_can_be():
    with pytest.raises(ValueError, match="allow_public_key_retrieval"):
        mysql_security_kwargs(MysqlOptions(allow_public_key_retrieval=False))
    assert mysql_security_kwargs(MysqlOptions(allow_public_key_retrieval=True)) == {}
    refused_with_a_key = MysqlOptions(server_public_key="PEM", allow_public_key_retrieval=False)
    assert mysql_security_kwargs(refused_with_a_key)["ssl_disabled"] is True
    _connect_pool("127.0.0.1", "tlsuser", MysqlOptions(ssl=MysqlSsl(ca=_file("ca.pem")), allow_public_key_retrieval=False))


# @verifies CONF-2-01, CONF-1, FR-020-01, CONF-1-1
def test_set_config_reads_the_mysql_fields():
    def configure(ca):
        DBModel.set_config(
            {
                "driver": "mysql", "host": "127.0.0.1", "port": PORT, "database": "testdb", "user": "tlsuser",
                "password": "testpass", "mysql": {"ssl": {"ca": _file(ca)}},
            }
        )
        return DBModel.transaction(lambda: leaves.execute_sql("SELECT 1 AS one", []))

    try:
        assert len(configure("ca.pem")) == 1
        with pytest.raises(Exception, match="(?i)certificate"):
            configure("other-ca.pem")
        with pytest.raises(ValueError, match="mysql2"):
            DBModel.set_config({"driver": "mysql", "database": "testdb", "mysql2": {}})
    finally:
        leaves.set_process_binding(None)


# @verifies CONF-8
def test_a_writer_takes_what_writer_config_leaves_out():
    """The host, the port, the user, the password and the TLS settings of the writer are those of the database's
    config."""
    config = {
        "driver": "mysql", "host": "127.0.0.1", "port": PORT, "database": "testdb", "user": "tlsuser",
        "password": "testpass", "mysql": {"ssl": {"ca": _file("ca.pem")}},
    }
    try:
        DBModel.set_config(config, {"writer_config": {"database": "testdb"}})
        rows = DBModel.with_writer(lambda: leaves.execute_sql("SHOW SESSION STATUS LIKE 'Ssl_cipher'", []))
        assert dicts(rows)[0]["Value"]
    finally:
        leaves.set_process_binding(None)


# @verifies FR-020-03
def test_mysql_no_tls_setting_is_ignored():
    """Each field of MysqlOptions and MysqlSsl: on a database that is not MySQL it fails before anything opens; on
    MySQL the connection with it ends otherwise than the one without it, so it takes effect or fails."""
    ca, other_ca = _file("ca.pem"), _file("other-ca.pem")
    cert, key = _file("client.pem"), _file("client.key")
    with open(_file("other-public.pem")) as pem:
        other_public_key = pem.read()
    trusted = {"ssl": {"ca": ca}}
    # field, user, host, the settings without it, how that ends, the settings with it, how that ends (None: connected)
    cases = [
        ("ssl", "tlsuser", "127.0.0.1", {}, None, {"ssl": {}}, "(?i)certificate"),
        ("ca", "tlsuser", "127.0.0.1", {"ssl": {}}, "(?i)certificate", trusted, None),
        ("cert", "tlsuser", "127.0.0.1", trusted, None, {"ssl": {"ca": ca, "cert": cert}}, "SSL"),
        ("cert", "certuser", "127.0.0.1", trusted, "Access denied", {"ssl": {"ca": ca, "cert": cert, "key": key}}, None),
        ("key", "tlsuser", "127.0.0.1", trusted, None, {"ssl": {"ca": ca, "key": key}}, "certfile"),
        (
            "reject_unauthorized", "tlsuser", "127.0.0.1", {"ssl": {"ca": other_ca}}, "(?i)certificate",
            {"ssl": {"ca": other_ca, "reject_unauthorized": False}}, None,
        ),
        (
            "verify_identity", "tlsuser", "127.0.0.2", trusted, "(?i)certificate",
            {"ssl": {"ca": ca, "verify_identity": False}}, None,
        ),
        # The key turns TLS off, so an account that requires TLS is refused; without `cryptography` PyMySQL fails
        # before that, as it cannot use the key.
        (
            "server_public_key", "tlsuser", "127.0.0.1", {}, None,
            {"server_public_key": other_public_key}, "Access denied|cryptography",
        ),
        (
            "allow_public_key_retrieval", "tlsuser", "127.0.0.1", {}, None,
            {"allow_public_key_retrieval": False}, "allow_public_key_retrieval",
        ),
    ]
    assert {case[0] for case in cases} == set(MysqlOptions._fields) | set(MysqlSsl._fields)

    def configure(user, host, mysql):
        DBModel.set_config(
            {
                "driver": "mysql", "host": host, "port": PORT, "database": "testdb", "user": user,
                "password": "testpass", "mysql": mysql,
            }
        )
        DBModel.transaction(lambda: leaves.execute_sql("SELECT 1 AS one", []))

    def _no_pool(config, role):
        raise AssertionError("a pool is built")

    try:
        for field, user, host, without, ends_without, settings, ends_with in cases:
            assert field not in {**without, **without.get("ssl", {})}, field
            assert field in {**settings, **settings.get("ssl", {})}, field
            for driver in ("postgres", "sqlite"):
                other = {"driver": driver, "host": "127.0.0.1", "port": 1, "database": "/nonexistent/db"}
                for config, options in (
                    ({**other, "mysql": settings}, None),
                    (other, {"writer_config": {"mysql": settings}}),
                ):
                    with pytest.raises(TypeError, match=r"cannot honor \['mysql'\]"):
                        DBModel.set_config(config, options)
                low_level = ConnectionConfig(driver=driver, mysql=MysqlOptions())
                with pytest.raises(TypeError, match=r"cannot honor \['mysql'\]"):
                    build_routing_config([ConnectionSetup(_no_pool, config=low_level)])
            for mysql, failure in ((without, ends_without), (settings, ends_with)):
                if failure is None:
                    configure(user, host, mysql)
                else:
                    with pytest.raises(Exception, match=failure):
                        configure(user, host, mysql)
    finally:
        leaves.set_process_binding(None)
