"""The large-volume test (``large_volume.py``) on SQLite."""

from conformance import behaviors_sqlite
from litedbmodel_runtime import SqliteDriver

from large_volume import check_large_volume


# @verifies CRUD-1, SQL-2, REL-1, CRUD-5, CRUD-6, GEN-2
def test_a_large_number_of_rows_and_of_values():
    check_large_volume("sqlite", behaviors_sqlite, SqliteDriver.in_memory([]))
