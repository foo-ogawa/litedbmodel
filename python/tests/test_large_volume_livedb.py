"""LIVE-DB (PG:5433, MySQL:3307): a large number of rows and of values (``large_volume.py``).

Gated behind LITEDBMODEL_LIVEDB=1 (the shared live-DB gate, ``livedb-gates.env``).
"""

from __future__ import annotations

import os

import pytest

from conformance import behaviors_mysql, behaviors_postgres
from conformance.livedb_runner import _mysql_cfg, _pg_cfg
from litedbmodel_runtime import MysqlDriver, PostgresDriver

from large_volume import check_large_volume

pytestmark = pytest.mark.skipif(os.environ.get("LITEDBMODEL_LIVEDB") != "1", reason="set LITEDBMODEL_LIVEDB=1 + docker up")


# @verifies CRUD-1, SQL-2, REL-1, CRUD-5, CRUD-6, GEN-2
def test_a_large_number_of_rows_and_of_values_on_postgres():
    check_large_volume("postgres", behaviors_postgres, PostgresDriver.connect(**_pg_cfg()))


# @verifies CRUD-1, SQL-2, REL-1, CRUD-5, CRUD-6, GEN-2
def test_a_large_number_of_rows_and_of_values_on_mysql():
    check_large_volume("mysql", behaviors_mysql, MysqlDriver.connect(**_mysql_cfg()))
