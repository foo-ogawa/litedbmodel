"""The examples of python/README.md (the ``readme-*`` regions are inserted there by ``npm run docs``): the
application's entry points, called on the module generated from the benchmark model."""

# #region readme-imports
from litedbmodel_runtime import DBModel, Middleware
from orm_bench import behaviors_sqlite as repo  # your generated module

# #endregion
import sqlite3

import pytest
from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Route
from starlette.testclient import TestClient

from litedbmodel_runtime import SqlOutsideScopeError, leaves

pytestmark = pytest.mark.no_ambient_scope


@pytest.fixture
def configured(tmp_path):
    path = str(tmp_path / "app.db")
    with sqlite3.connect(path) as setup:
        setup.execute("CREATE TABLE benchmark_users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT)")
    # #region readme-config
    # once, at start-up
    DBModel.set_config({"driver": "sqlite", "database": path})
    # #endregion
    yield path
    leaves.set_process_binding(None)


def _names(path):
    with sqlite3.connect(path) as other:
        return [name for (name,) in other.execute("SELECT name FROM benchmark_users ORDER BY id")]


# @verifies FR-007-01, REQ-1
def test_a_batch_writes_in_a_transaction_and_reads_sqlite(configured):
    # #region readme-run
    def add_user():
        # a write runs inside a transaction: COMMIT when the function returns, ROLLBACK when it raises
        DBModel.transaction(lambda: repo.create(email="ann@example.com", name="Ann"))
        return repo.find_unique(email="ann@example.com")

    user = Middleware.run(add_user)  # one connection for the whole unit of work
    # #endregion
    assert (user.email, user.name) == ("ann@example.com", "Ann")
    assert _names(configured) == ["Ann"]


# @verifies FR-007-01, REQ-1
def test_a_transaction_commits_or_rolls_back_sqlite(configured):
    DBModel.transaction(lambda: repo.create(email="ann@example.com", name="Ann"))

    # #region readme-transaction
    def rename():
        user = repo.find_unique(email="ann@example.com")
        repo.update(id=user.id, name="Anne")

    DBModel.transaction(rename)  # a transaction is a connection scope of its own
    # #endregion
    assert _names(configured) == ["Anne"]

    def rename_and_fail():
        repo.update(id=1, name="Bob")
        raise RuntimeError("cancel")

    with pytest.raises(RuntimeError):
        DBModel.transaction(rename_and_fail)
    assert _names(configured) == ["Anne"]


# @verifies REQ-1-01, FR-006-02
def test_sql_outside_a_scope_fails_sqlite(configured):
    with pytest.raises(Exception) as failure:
        repo.find_unique(email="ann@example.com")
    assert isinstance(failure.value.__cause__, SqlOutsideScopeError)


# @verifies FR-006-01
def test_each_request_of_a_web_server_is_a_scope_sqlite(configured):
    DBModel.transaction(lambda: repo.create(email="ann@example.com", name="Ann"))

    # #region readme-web
    def show_user(request):
        user = repo.find_unique(email=request.path_params["email"])
        if user is None:
            return JSONResponse({}, status_code=404)
        return JSONResponse({"name": user.name})

    app = Starlette(routes=[Route("/users/{email}", show_user)])
    # #endregion
    with TestClient(app) as client:
        assert client.get("/users/ann@example.com").json() == {"name": "Ann"}


# @verifies CONF-13, FR-042-01
def test_a_connection_you_opened_runs_the_generated_calls_sqlite(tmp_path):
    path = str(tmp_path / "own.db")
    with sqlite3.connect(path) as setup:
        setup.execute("CREATE TABLE benchmark_users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT)")
        setup.execute("INSERT INTO benchmark_users (email, name) VALUES ('ann@example.com', 'Ann')")

    # #region readme-connection
    from litedbmodel_runtime import SqliteDriver, with_leaf_transport

    conn = sqlite3.connect(path)  # a connection you opened
    user = with_leaf_transport(SqliteDriver(conn), "sqlite", lambda: repo.find_unique(email="ann@example.com"))
    # #endregion
    conn.close()
    assert user.name == "Ann"


# @verifies REL-8
def test_a_relation_is_read_from_a_returned_row_sqlite(tmp_path):
    from userrepo import user_repo  # generated from the class of the README

    path = str(tmp_path / "relation.db")
    with sqlite3.connect(path) as setup:
        setup.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)")
        setup.execute("CREATE TABLE posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT)")
        setup.execute("INSERT INTO users VALUES (1, 'Alice')")
        setup.execute("INSERT INTO posts VALUES (1, 1, 'First'), (2, 1, 'Second'), (3, 2, 'Other')")
    DBModel.set_config({"driver": "sqlite", "database": path})

    def titles_of():
        # #region readme-relation
        user = user_repo.with_posts(1)
        titles = [post.title for post in user.posts] if user else []
        # #endregion
        return titles

    titles = Middleware.run(titles_of)
    leaves.set_process_binding(None)
    assert titles == ["First", "Second"]
