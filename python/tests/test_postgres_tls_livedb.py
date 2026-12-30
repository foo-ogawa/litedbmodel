"""TLS to PostgreSQL, on the TLS-only server of docker-compose.tls.yml.

Gated behind LITEDBMODEL_LIVEDB=1 (the shared live-DB gate, ``livedb-gates.env``).
"""

from __future__ import annotations

import os

import pytest

from litedbmodel_runtime import ConnectionConfig, PostgresDriver, pg_pool_factory, with_leaf_transport
from litedbmodel_runtime.connection_routing import resolve_connection_config
from litedbmodel_runtime.leaves import execute_sql

pytestmark = pytest.mark.skipif(os.environ.get("LITEDBMODEL_LIVEDB") != "1", reason="set LITEDBMODEL_LIVEDB=1 + docker up")

TLS_DIR = os.environ.get("TEST_TLS_DIR", "/tmp/litedbmodel-tls")
PORT = int(os.environ.get("TEST_TLS_PG_PORT", "5434"))


def _connect_pool(host):
    """The pool ``DBModel.set_config`` would build, with one connection taken from it."""
    config = ConnectionConfig(
        driver="postgres", host=host, port=PORT, user="testuser", password="testpass", database="postgres"
    )
    pool, close = pg_pool_factory()(resolve_connection_config(config), "reader")
    try:
        pool.release(pool.acquire())
    finally:
        close()


def _connect_driver(host):
    driver = PostgresDriver.connect(host=host, port=PORT, user="testuser", password="testpass", dbname="postgres")
    try:
        with_leaf_transport(driver, "postgres", lambda: execute_sql("SELECT 1 AS one", []))
    finally:
        driver.close()


# @verifies CONF-5, CONF-5-1
@pytest.mark.parametrize("connect", [_connect_pool, _connect_driver])
@pytest.mark.parametrize(
    "mode, root, host, failure",
    [
        ("require", "ca.pem", "127.0.0.1", None),
        ("require", None, "127.0.0.2", None),  # without a CA, libpq's require encrypts without checking
        ("require", "other-ca.pem", "127.0.0.1", "certificate"),
        ("disable", "ca.pem", "127.0.0.1", "pg_hba.conf"),
        (None, None, "127.0.0.2", None),  # unset leaves the choice to libpq, which encrypts without checking
    ],
)
def test_the_connection_follows_pgsslmode(monkeypatch, connect, mode, root, host, failure):
    for name, value in (("PGSSLMODE", mode), ("PGSSLROOTCERT", root and os.path.join(TLS_DIR, root))):
        if value is None:
            monkeypatch.delenv(name, raising=False)
        else:
            monkeypatch.setenv(name, value)
    if failure is None:
        connect(host)
    else:
        with pytest.raises(Exception, match=failure):
            connect(host)
