"""A PostgreSQL BIT(1) column declared boolean, and a BIT(n) column declared an integer, are read as the value the bits hold;
one declared a text is its digits.

Gated behind LITEDBMODEL_TX_ISOLATION=1 + docker up (PG:5433), like the other live python suites.
"""

from __future__ import annotations

import os

import pytest

from litedbmodel_runtime import Middleware, PostgresDriver, context_for_driver
from litedbmodel_runtime.leaves import query, with_leaf_transport
from litedbmodel_runtime.middleware import create_middleware, raw_execute, use

pytestmark = pytest.mark.skipif(os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1", reason="set LITEDBMODEL_TX_ISOLATION=1 + docker up")

TBL = f"scp_pgbit_py_{os.getpid()}"
LARGEST = 2**63 - 1


def _optional(kind):
    return {"nullable": kind, "optional": False}


FIELDS = {"model": "Bit", "columns": [["flag", _optional("bool")], ["bits", _optional("int")], ["wide", _optional("int")], ["text", _optional("string")]]}
LIST = {"model": "Bit", "columns": [["list", _optional({"list": _optional("int")})]]}


@pytest.fixture
def driver():
    d = PostgresDriver.connect(
        host=os.environ.get("TEST_DB_HOST", "127.0.0.1"),
        port=int(os.environ.get("TEST_DB_PORT", "5433")),
        user=os.environ.get("TEST_DB_USER", "testuser"),
        password=os.environ.get("TEST_DB_PASSWORD", "testpass"),
        dbname=os.environ.get("TEST_DB_NAME", "testdb"),
    )
    d.exec_ddl([
        f"DROP TABLE IF EXISTS {TBL}",
        f"CREATE TABLE {TBL} (id INT PRIMARY KEY, flag BIT(1), bits BIT(3), wide BIT(64), loose VARBIT, list BIT(2)[], total NUMERIC)",
        f"INSERT INTO {TBL} VALUES (1, B'1', B'101', {LARGEST}::bit(64), B'101', ARRAY[B'11'], 101), (2, B'0', B'000', 0::bit(64), B'', NULL, 0), (3, NULL, NULL, NULL, NULL, NULL, NULL)",
    ])
    yield d
    d.exec_ddl([f"DROP TABLE IF EXISTS {TBL}"])
    d.close()


@pytest.fixture(params=["driver rows", "middleware rows"])
def read(driver, request):
    def rows(columns, where="", fields=FIELDS):
        def run():
            if request.param == "middleware rows":
                use(create_middleware(execute=lambda _state, next_, sql, params: [dict(row) for row in next_(sql, params)]))
            sql = f"SELECT {columns} FROM {TBL} {where} ORDER BY id"
            return with_leaf_transport(context_for_driver(driver), "postgres", lambda: query(sql, [], "Bit.find", "", 0, 0, None, fields, lambda found, pos: [[row[i] for i in pos] for row in found]))
        return Middleware.run(run)
    return rows


# @verifies COL-8
def test_postgres_bit_columns_are_read_as_the_values_they_hold(read):
    rows = read("flag, bits, wide, bits AS text")
    assert rows == [[True, 5, LARGEST, "101"], [False, 0, 0, "000"], [None, None, None, None]]
    assert [type(v) for v in rows[0]] == [bool, int, int, str]
    # The digits of a NUMERIC are those of a decimal.
    assert read("flag, total AS bits, wide, NULL AS text", "WHERE id = 1") == [[True, 101, LARGEST, None]]


# @verifies COL-8, COL-8-1
def test_postgres_bits_that_are_no_number_fail_where_one_is_declared(read):
    for columns, fields in (("flag, loose AS bits, wide, NULL AS text", FIELDS), ("bits AS flag, bits, wide, NULL AS text", FIELDS), ("list", LIST)):
        with pytest.raises(Exception) as failure:
            read(columns, "WHERE id = 1", fields)
        assert failure.value.code == "TYPE_MISMATCH"


# @verifies COL-8, RAW-2
def test_postgres_bits_of_raw_sql_are_their_digits(driver):
    ctx = context_for_driver(driver)
    rows = Middleware.run(lambda: with_leaf_transport(ctx, "postgres", lambda: raw_execute(ctx, f"SELECT bits, loose, list FROM {TBL} WHERE id = 1").rows))
    assert [dict(row) for row in rows] == [{"bits": "101", "loose": "101", "list": ["11"]}]
