"""A MySQL BIT(1) column declared boolean, and a BIT(n) column declared an integer, hold the value that is read and
written.

Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (MySQL:3307), like the other live python suites.
"""

from __future__ import annotations

import os

import pytest

from litedbmodel_runtime import MysqlDriver, context_for_driver, transaction
from litedbmodel_runtime.driver import row_dicts
from litedbmodel_runtime.leaves import execute_sql, query, with_leaf_transport, write_sql

pytestmark = pytest.mark.skipif(os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1", reason="set LITEDBMODEL_TX_ISOLATION=1 + docker up")

TBL = f"scp_bit_py_{os.getpid()}"
LARGEST = 2**63 - 1
NULLABLE = {"nullable": "int", "optional": False}
FIELDS = {"model": "Bit", "columns": [["id", "int"], ["flag", {"nullable": "bool", "optional": False}], ["bits", NULLABLE], ["wide", NULLABLE]]}
CASTS = {"db": None, "parts": None, "guard": None, "cast": {"bool": ["flag"]}}


@pytest.fixture
def driver():
    d = MysqlDriver.connect(
        host=os.environ.get("TEST_MYSQL_HOST", "127.0.0.1"),
        port=int(os.environ.get("TEST_MYSQL_PORT", "3307")),
        user=os.environ.get("TEST_MYSQL_USER", "testuser"),
        password=os.environ.get("TEST_MYSQL_PASSWORD", "testpass"),
        dbname=os.environ.get("TEST_MYSQL_DB", "testdb"),
    )
    d.exec_ddl([
        f"DROP TABLE IF EXISTS {TBL}",
        f"CREATE TABLE {TBL} (id INT PRIMARY KEY, flag BIT(1), bits BIT(8), wide BIT(64), code VARBINARY(1))",
        f"INSERT INTO {TBL} VALUES (1, b'1', 5, {LARGEST}, x'41'), (2, b'0', 0, 0, NULL), (3, NULL, NULL, NULL, NULL)",
    ])
    yield d
    d.exec_ddl([f"DROP TABLE IF EXISTS {TBL}"])
    d.close()


def _leaf(d, fn):
    ctx = context_for_driver(d)
    return with_leaf_transport(ctx, "mysql", lambda: transaction(ctx, fn, None, "mysql"))


def _read(d, sql):
    return _leaf(d, lambda: query(sql, [], "Bit.find", "", 0, 0, CASTS, FIELDS, lambda rows, pos: [[row[i] for i in pos] for row in rows]))


# @verifies COL-8
def test_bit_columns_are_read_as_the_values_they_hold(driver):
    rows = _read(driver, f"SELECT id, flag, bits, wide FROM {TBL} ORDER BY id")
    assert rows == [[1, True, 5, LARGEST], [2, False, 0, 0], [3, None, None, None]]
    assert [type(v) for v in rows[0]] == [int, bool, int, int]


# @verifies COL-8, COL-8-1
@pytest.mark.parametrize("column", ["flag", "bits"])
def test_a_column_of_bytes_that_is_not_bit_fails(driver, column):
    select = ", ".join(f"code AS {name}" if name == column else f"{name}" for name in ("id", "flag", "bits", "wide"))
    with pytest.raises(Exception) as failure:
        _read(driver, f"SELECT {select} FROM {TBL} WHERE id = 1")
    assert failure.value.code == "TYPE_MISMATCH"


# A Python int has no upper bound, as for a BIGINT UNSIGNED column.
# @verifies COL-8
def test_a_bit_column_past_64_bits_signed_is_read_as_the_value_it_holds(driver):
    driver.exec_ddl([f"UPDATE {TBL} SET wide = b'{'1' * 64}' WHERE id = 1"])
    assert _read(driver, f"SELECT id, flag, bits, wide FROM {TBL} WHERE id = 1") == [[1, True, 5, 2**64 - 1]]


# @verifies COL-8
def test_bit_columns_are_written_as_the_values_given(driver):
    _leaf(driver, lambda: write_sql(f"INSERT INTO {TBL} (id, flag, bits, wide) VALUES (?, ?, ?, ?)", [4, True, 7, LARGEST], "Bit.create", "", 0, 0, None))
    saved = row_dicts(_leaf(driver, lambda: execute_sql(f"SELECT flag + 0 AS flag, bits + 0 AS bits, CAST(wide + 0 AS SIGNED) AS wide FROM {TBL} WHERE id = 4", [], "Bit.find", "", 0, 0, None)))
    assert saved == [{"flag": 1, "bits": 7, "wide": LARGEST}]
