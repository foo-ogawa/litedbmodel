"""A list a generated write sends to MySQL: every number of it is stored as it is. MySQL reads a fraction out of a JSON number
to about 16 digits, so the leaf sends its digits as a text. The statements are the TS compiler's own mysql output.

Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (MySQL:3307), like the other live python suites.
"""

from __future__ import annotations

import os

import pytest

from litedbmodel_runtime import MysqlDriver
from litedbmodel_runtime.leaves import execute_sql, with_leaf_transport

pytestmark = pytest.mark.skipif(os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1", reason="set LITEDBMODEL_TX_ISOLATION=1 + docker up")

TBL = f"scp_numbers_py_{os.getpid()}"
VALUES = [i * 0.6180339887498949 % 1 for i in range(1, 2001)] + [3.0, 1e20, 1e300, 1e-30, 5e-324, -0.1]
ROWS = [{"d": d, "id": i} for i, d in enumerate(VALUES)]


@pytest.fixture
def driver():
    d = MysqlDriver.connect(
        host=os.environ.get("TEST_MYSQL_HOST", "127.0.0.1"),
        port=int(os.environ.get("TEST_MYSQL_PORT", "3307")),
        user=os.environ.get("TEST_MYSQL_USER", "testuser"),
        password=os.environ.get("TEST_MYSQL_PASSWORD", "testpass"),
        dbname=os.environ.get("TEST_MYSQL_DB", "testdb"),
    )
    d.exec_ddl([f"DROP TABLE IF EXISTS {TBL}", f"CREATE TABLE {TBL} (id INT PRIMARY KEY, d DOUBLE)"])
    yield d
    d.exec_ddl([f"DROP TABLE IF EXISTS {TBL}"])
    d.close()


def test_mysql_list_keeps_every_number(driver):
    def run(sql, params, write=None):
        opts = {"db": None, "guard": None, "whereDynamic": None, "write": write}
        return with_leaf_transport(driver, "mysql", lambda: execute_sql({"sql": sql, "params": params, "opts": opts}))

    def saved():
        return [r["d"] for r in run(f"SELECT d FROM {TBL} ORDER BY id", [])]

    write = {"returning": False}
    run(f"INSERT INTO {TBL} (d, id) SELECT JSON_UNQUOTE(jt.d), JSON_UNQUOTE(jt.id) FROM JSON_TABLE(?, '$[*]' COLUMNS(d JSON PATH '$.d', id JSON PATH '$.id')) jt", [ROWS], write)
    assert saved() == VALUES
    run(f"UPDATE {TBL} SET d = 0", [], write)
    run(f"UPDATE {TBL} AS u JOIN JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', d DOUBLE PATH '$.d')) AS v ON u.id = v.id SET u.d = v.d", [ROWS], write)
    assert saved() == VALUES
    found = run(f"SELECT id FROM {TBL} WHERE d IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DOUBLE PATH '$')) jt)", [VALUES])
    assert len(found) == len(VALUES)
