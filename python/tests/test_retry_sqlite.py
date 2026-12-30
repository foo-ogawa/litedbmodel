"""How often a transaction runs again, on a file of SQLite. It has no connection to lose and no deadlock: the function of the
transaction fails as with one, and what runs again is the same on every database."""

from __future__ import annotations

import time

import pytest

from litedbmodel_runtime import DBModel, Middleware, close_all_pools, leaves


@pytest.fixture(autouse=True)
def closed():
    yield
    close_all_pools()
    leaves.set_process_binding(None)


# @verifies FR-032-02, FR-032-04
@pytest.mark.no_ambient_scope
def test_a_transaction_runs_again_the_times_that_are_set_sqlite(tmp_path):
    DBModel.set_config({"driver": "sqlite", "database": str(tmp_path / "db.sqlite")})

    def tried(*failures):
        """Writes a row in each run, which then fails with the next of ``failures``; gives when each run began."""
        at = []

        def work():
            at.append(time.monotonic())
            DBModel.execute(f"INSERT INTO retry (run) VALUES ({len(at)})")
            if len(at) <= len(failures):
                raise failures[len(at) - 1]

        try:
            DBModel.transaction(work, retry_limit=3, retry_duration=40)
        except RuntimeError as error:
            return at, error
        return at, None

    def body():
        DBModel.execute("CREATE TABLE retry (run INT)")
        lost, deadlock = RuntimeError("server closed the connection unexpectedly"), RuntimeError("deadlock detected")
        at, error = tried(lost, deadlock)
        assert error is None and len(at) == 3
        assert at[1] - at[0] >= 0.04 and at[2] - at[1] >= 0.08
        at, error = tried(deadlock, deadlock, deadlock)
        assert error is deadlock and len(at) == 3
        assert [row["run"] for row in DBModel.query("SELECT run FROM retry")] == [3]

    Middleware.run(body)
