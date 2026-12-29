"""``in_transaction``: whether this code is in a transaction of the database, whatever is open on another."""

from __future__ import annotations

import pytest

from litedbmodel_runtime import DBModel, Middleware, close_all_pools, leaves


@pytest.fixture(autouse=True)
def _clean():
    close_all_pools()
    leaves.set_process_binding(None)
    yield
    close_all_pools()
    leaves.set_process_binding(None)


# @verifies TX-10, TX-10-02, MDB-1-01
def test_in_transaction_is_of_the_database_asked(tmp_path):
    assert DBModel.in_transaction() is False  # nothing is configured
    DBModel.set_config({"driver": "sqlite", "database": str(tmp_path / "default.db")})
    a = DBModel.create_db_base({"driver": "sqlite", "database": str(tmp_path / "a.db")}, {"connection": "a"})

    def now():
        return DBModel.in_transaction(), a.in_transaction()

    seen = [now()]  # outside a request

    def fails():
        seen.append(now())
        raise RuntimeError("undo")

    def body():
        seen.append(now())
        DBModel.with_writer(lambda: seen.append(now()))
        a.transaction(lambda: (seen.append(now()), DBModel.transaction(lambda: seen.append(now())), seen.append(now())))
        with pytest.raises(RuntimeError, match="undo"):
            DBModel.transaction(fails)
        seen.append(now())

    Middleware.run(body)
    no, both = (False, False), (True, True)
    assert seen == [no, no, no, (False, True), both, (False, True), (True, False), no]
