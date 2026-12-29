"""MySQL takes the records of a batch write and the values of a list as ONE JSON text. A value is stored, and found, as
it was written: each statement below is one the TS generator makes, run through the leaf a generated module calls.

Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (MySQL:3307), like the other live python suites.
"""

from __future__ import annotations

import os

import pytest

from litedbmodel_runtime import MysqlDriver, context_for_driver, transaction
from litedbmodel_runtime.driver import row_dicts
from litedbmodel_runtime.leaves import execute_sql, with_leaf_transport, write_sql

pytestmark = pytest.mark.skipif(os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1", reason="set LITEDBMODEL_TX_ISOLATION=1 + docker up")

TBL = f"scp_numbers_py_{os.getpid()}"
# MySQL rounds the second when it reads it out of JSON as a number, and reads an integer past 64 bits as another one.
FRACTIONS = [0.1 + 0.2, 123456789012345.67, 1 / 3, -1.5, 1e-7, 1e25]
WIDE = [2**63, 2**64 - 1, 10**25, -(10**25), 2**63 - 1, 1]
SOURCE = "JSON_TABLE(?, '$[*]' COLUMNS(id DECIMAL(65,30) PATH '$.id', d DOUBLE PATH '$.d', w DECIMAL(65,30) PATH '$.w')) jt"


@pytest.fixture
def driver():
    d = MysqlDriver.connect(
        host=os.environ.get("TEST_MYSQL_HOST", "127.0.0.1"),
        port=int(os.environ.get("TEST_MYSQL_PORT", "3307")),
        user=os.environ.get("TEST_MYSQL_USER", "testuser"),
        password=os.environ.get("TEST_MYSQL_PASSWORD", "testpass"),
        dbname=os.environ.get("TEST_MYSQL_DB", "testdb"),
    )
    d.exec_ddl([f"DROP TABLE IF EXISTS {TBL}", f"CREATE TABLE {TBL} (id INT PRIMARY KEY, d DOUBLE, w DECIMAL(40,0))"])
    yield d
    d.exec_ddl([f"DROP TABLE IF EXISTS {TBL}"])
    d.close()


def _leaf(d, fn):
    ctx = context_for_driver(d)
    return with_leaf_transport(ctx, "mysql", lambda: transaction(ctx, fn, None, "mysql"))


def _insert(d, records):
    _leaf(d, lambda: write_sql(f"INSERT INTO {TBL} (id, d, w) SELECT jt.id, jt.d, jt.w FROM {SOURCE}", [records], "Row.createMany", "", 0, 0, None))


def _read(d, sql, params=()):
    return row_dicts(_leaf(d, lambda: execute_sql(sql, list(params), "Row.find", "", 0, 0, None)))


# @verifies SQL-2
def test_a_batch_and_a_list_keep_every_digit(driver):
    records = [{"id": i, "d": d, "w": w} for i, (d, w) in enumerate(zip(FRACTIONS, WIDE))]
    before = [dict(r) for r in records]
    _insert(driver, records)
    assert records == before  # the caller's rows stay as they are
    saved = _read(driver, f"SELECT d, CAST(w AS CHAR) AS w FROM {TBL} ORDER BY id")
    assert [(r["d"], r["w"]) for r in saved] == [(d, str(w)) for d, w in zip(FRACTIONS, WIDE)]

    ids = list(range(len(FRACTIONS)))
    found = _read(driver, f"SELECT id FROM {TBL} WHERE d IN (SELECT v FROM JSON_TABLE(?, '$[*]' COLUMNS(v DOUBLE PATH '$')) jt) ORDER BY id", [FRACTIONS])
    assert [r["id"] for r in found] == ids
    keys = "(d, w) IN (SELECT a, b FROM JSON_TABLE(?, '$[*]' COLUMNS(a DOUBLE PATH '$[0]', b DECIMAL(65,30) PATH '$[1]')) jt)"
    found = _read(driver, f"SELECT id FROM {TBL} WHERE {keys} ORDER BY id", [[list(k) for k in zip(FRACTIONS, WIDE)]])
    assert [r["id"] for r in found] == ids


# @verifies SQL-2
def test_records_of_other_fields_keep_every_digit(driver):
    records = [{"id": 0, "w": 1}, {"id": 1, "d": FRACTIONS[1]}, {"d": FRACTIONS[0], "id": 2, "w": 2**64 - 1}]
    _insert(driver, records)
    saved = _read(driver, f"SELECT d, CAST(w AS CHAR) AS w FROM {TBL} ORDER BY id")
    assert [(r["d"], r["w"]) for r in saved] == [(None, "1"), (FRACTIONS[1], None), (FRACTIONS[0], str(2**64 - 1))]


# @verifies SQL-2
@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
def test_a_batch_with_nan_or_an_infinity_fails(driver, value):
    with pytest.raises(Exception, match="Invalid JSON text"):
        _insert(driver, [{"id": 1, "d": 1.5, "w": 1}, {"id": 2, "d": value, "w": 1}])
    assert _read(driver, f"SELECT id FROM {TBL}") == []
