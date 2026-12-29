"""The settings of the connections, given to ``DBModel.set_config`` and seen from the database: the logger, and what
``writer_config`` leaves out. TypeScript, Go, PHP and Rust have the same scenarios."""

from __future__ import annotations

import os
import threading
import time

import pytest

from litedbmodel_runtime import DBModel, Middleware, close_all_pools, leaves

TABLE = "connection_settings_py"


def _config(kind, tmp_path):
    if kind == "sqlite":
        return {"driver": "sqlite", "database": str(tmp_path / "db.sqlite")}
    if os.environ.get("LITEDBMODEL_TX_ISOLATION") != "1":
        pytest.skip("set LITEDBMODEL_TX_ISOLATION=1 + docker up")
    env, port = ("TEST_DB", 5433) if kind == "postgres" else ("TEST_MYSQL", 3307)
    return {
        "driver": kind,
        "host": os.environ.get(f"{env}_HOST", "127.0.0.1"),
        "port": int(os.environ.get(f"{env}_PORT", port)),
        "user": os.environ.get(f"{env}_USER", "testuser"),
        "password": os.environ.get(f"{env}_PASSWORD", "testpass"),
        "database": os.environ.get("TEST_DB_NAME" if kind == "postgres" else "TEST_MYSQL_DB", "testdb"),
    }


@pytest.fixture(autouse=True)
def closed():
    yield
    close_all_pools()
    leaves.set_process_binding(None)


class _Log:
    def __init__(self):
        self.statements, self.failures = [], []

    def debug(self, message, *args):
        text = message % args
        if text.startswith("SQL: "):
            self.statements.append(text[len("SQL: "):].split(" (params:")[0])

    def info(self, message, *args):
        pass

    warning = info

    def error(self, message, *args):
        self.failures.append(message % args)


# @verifies FR-041-04, CONF-3-01
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize("kind", ["sqlite", "postgres", "mysql"])
def test_the_logger_gets_each_statement_the_end_of_each_transaction_and_each_failure(kind, tmp_path):
    config, log = _config(kind, tmp_path), _Log()
    missing = f"SELECT v FROM {TABLE}_none"

    def insert(v):
        return f"INSERT INTO {TABLE} (v) VALUES ({v})"

    def undone():
        DBModel.execute(insert(2))
        raise KeyError("undo")

    def table(*statements):
        DBModel.set_config(config)
        Middleware.run(lambda: [DBModel.execute(statement) for statement in statements])

    def scenario():
        DBModel.transaction(lambda: DBModel.execute(insert(1)))
        with pytest.raises(KeyError, match="undo"):
            DBModel.transaction(undone)
        assert log.failures == []
        with pytest.raises(Exception, match=f"{TABLE}_none"):
            DBModel.transaction(lambda: DBModel.execute(missing))
        with pytest.raises(Exception, match=f"{TABLE}_none"):
            DBModel.execute(missing)

    table(f"DROP TABLE IF EXISTS {TABLE}", f"CREATE TABLE {TABLE} (v INT)")
    DBModel.set_config(config, logger=log)
    Middleware.run(scenario)
    table(f"DROP TABLE {TABLE}")

    assert log.statements == ["BEGIN", insert(1), "COMMIT", "BEGIN", insert(2), "ROLLBACK", "BEGIN", missing, "ROLLBACK", missing]
    assert len(log.failures) == 2 and all(missing in failure for failure in log.failures)


# The database of the writer (one every server has), and what a session of it says of its settings.
WRITER = {
    "postgres": ("postgres", "SELECT current_database() AS db, current_user AS usr, current_setting('statement_timeout') AS time", "7s"),
    "mysql": ("information_schema", "SELECT DATABASE() AS db, SUBSTRING_INDEX(CURRENT_USER(), '@', 1) AS usr, @@SESSION.max_execution_time AS time", "7000"),
}


# @verifies FR-041-03, CONF-8
@pytest.mark.no_ambient_scope
@pytest.mark.parametrize("kind", ["postgres", "mysql"])
def test_a_setting_the_writer_leaves_out_is_that_of_the_main_configuration(kind, tmp_path):
    config = _config(kind, tmp_path)
    database, settings, query_time = WRITER[kind]
    DBModel.set_config({**config, "max": 1, "timeout": 1, "query_timeout": 7}, writer_config={"database": database})

    row = Middleware.run(lambda: DBModel.transaction(lambda: DBModel.query(settings)))[0]
    assert [str(row[name]) for name in ("db", "usr", "time")] == [database, config["user"], query_time]

    # The writer has one connection too, and a request waits for it as long: its host, port and password are those above.
    held, done = threading.Event(), threading.Event()

    def hold():
        held.set()
        done.wait(10)

    holder = threading.Thread(target=lambda: Middleware.run(lambda: DBModel.transaction(lambda: (DBModel.query(settings), hold()))))
    holder.start()
    try:
        assert held.wait(10)
        start = time.monotonic()
        with pytest.raises(Exception):
            Middleware.run(lambda: DBModel.transaction(lambda: DBModel.query(settings)))
        assert 0.9 <= time.monotonic() - start < 3
    finally:
        done.set()
        holder.join(10)

    # A query_timeout of 0 in writer_config is not given.
    DBModel.set_config({**config, "query_timeout": 7}, writer_config={"database": database, "query_timeout": 0})
    row = Middleware.run(lambda: DBModel.transaction(lambda: DBModel.query(settings)))[0]
    assert str(row["time"]) == query_time


# @verifies FR-041-03, FR-041-05, FR-041-06
@pytest.mark.no_ambient_scope
def test_a_request_waits_for_the_connections_of_the_writer_as_the_main_configuration_says_sqlite(tmp_path):
    def request(then):
        Middleware.run(lambda: DBModel.transaction(then))

    def second(size):
        """What a second request gets while a first one holds a connection of the writer, another file that leaves both out."""
        DBModel.set_config({**_config("sqlite", tmp_path), "max": size, "timeout": 1}, writer_config={"driver": "sqlite", "database": str(tmp_path / "writer.sqlite")})
        got = []

        def run():
            start = time.monotonic()
            try:
                request(lambda: None)
                got.append(None)
            except TimeoutError:
                got.append(time.monotonic() - start)

        def hold():
            thread = threading.Thread(target=run)
            thread.start()
            thread.join(10)

        request(hold)
        return got[0]

    assert 0.9 <= second(1) < 3
    assert second(2) is None


# @verifies FR-041-07
@pytest.mark.no_ambient_scope
def test_a_connection_not_used_for_the_time_that_is_set_is_closed_sqlite(tmp_path):
    def opened():
        """The files of the database this process has open (Linux)."""
        names = []
        for fd in os.listdir("/proc/self/fd"):
            try:
                names.append(os.readlink(f"/proc/self/fd/{fd}"))
            except OSError:
                pass
        return [name for name in names if name.endswith("db.sqlite")]

    def open_after(idle, seconds):
        DBModel.set_config({**_config("sqlite", tmp_path), "idle_timeout_millis": idle})
        Middleware.run(lambda: DBModel.query("SELECT 1 AS one"))
        assert len(opened()) == 1
        time.sleep(seconds)
        return len(opened())

    assert open_after(100, 1) == 0
    assert open_after(60000, 1) == 1
