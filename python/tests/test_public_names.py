"""The public names of the Python runtime are ``litedbmodel_runtime.__all__``, and the API reference (docs/api/python)
lists them. The other names stay in the submodules, out of the package's ``__all__``."""

from __future__ import annotations

import __future__

import re
import shutil
import sqlite3
import subprocess
import sys
import types
from pathlib import Path

import pytest

import litedbmodel_runtime
from litedbmodel_runtime import SqliteDriver, context_for_driver, with_leaf_transport

# @implements API-1
PYTHON = Path(__file__).resolve().parents[1]


# @implements API-1
def documented_names():
    """The names the API reference lists: the pages its index links, and what the index writes in full."""
    index = (PYTHON.parent / "docs/api/python/README.md").read_text()
    written = index[index.index("\n## Enumerations") : index.index("\n## Classes")]
    pages = re.findall(r"\]\((?:classes|interfaces|functions)/(\w+)\.md\)", index)
    return set(pages) | set(re.findall(r"(?m)^### (\w+)$", written))


# @implements API-1
def benchmark_database(path):
    with sqlite3.connect(path) as setup:
        setup.execute("CREATE TABLE benchmark_users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT)")
        setup.execute("INSERT INTO benchmark_users (email, name) VALUES ('ann@example.com', 'Ann')")


# @verifies API-1-01
def test_the_exports_are_the_names_the_api_reference_lists():
    exported = set(litedbmodel_runtime.__all__) - {"__version__"}
    assert exported == documented_names()
    imported = {}
    exec("from litedbmodel_runtime import *", imported)
    assert exported <= set(imported)
    # beside them the package holds only its submodules and private names
    others = {
        name
        for name, value in vars(litedbmodel_runtime).items()
        if not name.startswith("_") and not isinstance(value, (types.ModuleType, __future__._Feature))
    }
    assert others - exported == set()


# @verifies API-1, CONF-3-1
def test_the_names_an_application_writes_are_public_and_the_leaves_are_not():
    for name in [
        "DBModel", "Middleware", "transaction", "TransactionOptions", "create_middleware", "use", "Logger",
        "raw_execute", "raw_query", "SqlFailure", "LimitExceededError", "TransactionRolledBackError",
        "with_leaf_transport", "ExecutionContext", "LogReceiver",
        # the types of the configuration, the drivers and the pool factories
        "ConnectionConfig", "ConnectionSetup", "RoutingConfig", "Driver", "SqliteDriver", "PostgresDriver", "MysqlDriver",
        "pg_pool_factory", "mysql_pool_factory",
    ]:
        assert name in litedbmodel_runtime.__all__, name
    for name in ["query", "write_sql", "distinct", "related"]:
        with pytest.raises(ImportError):
            exec(f"from litedbmodel_runtime import {name}", {})


# @verifies API-1
def test_generated_code_imports_what_it_alone_uses_from_the_submodules():
    generated = [*PYTHON.glob("conformance/*behaviors_*.py"), *PYTHON.glob("orm_bench/*behaviors_*.py")]
    assert generated
    for module in generated:
        imports = set(re.findall(r"(?m)^from (litedbmodel_runtime\S*) import", module.read_text()))
        # the file an application imports has those of its parts, and the classes of its rows a base
        rows = {"litedbmodel_runtime.leaves", "litedbmodel_runtime.relations"} if module.name.endswith("_rows.py") else {"litedbmodel_runtime.leaves"}
        has_parts = module.with_name(f"_{module.stem}_rows.py").exists()
        assert imports == (set() if has_parts else rows), module.name


# @verifies API-1
@pytest.mark.no_ambient_scope
def test_a_generated_module_is_called_under_a_connection_or_an_execution_context(tmp_path):
    from orm_bench import behaviors_sqlite as repo

    path = str(tmp_path / "app.db")
    benchmark_database(path)
    driver = SqliteDriver(sqlite3.connect(path))
    for given in (driver, context_for_driver(driver)):
        user = with_leaf_transport(given, "sqlite", lambda: repo.find_unique(email="ann@example.com"))
        assert user.name == "Ann"


# A user's module outside this tree, holding the generated code of its models and declarations typed by the public
# names, on the package as the distribution holds it: it compiles, its annotations resolve, and it runs.
# @implements API-1
APPLICATION = '''
from typing import Optional

from litedbmodel_runtime import (
    DBModel, ExecutionContext, Middleware, SqlFailure, SqliteDriver, TransactionOptions, with_leaf_transport,
)

from orm_bench import behaviors_sqlite as models


def find(email: str) -> Optional[models.User]:
    return models.find_unique(email=email)


def under(given: "SqliteDriver | ExecutionContext", email: str) -> Optional[models.User]:
    return with_leaf_transport(given, "sqlite", lambda: find(email))


def run(path: str, options: Optional[TransactionOptions] = None) -> Optional[models.User]:
    DBModel.set_config({"driver": "sqlite", "database": path})
    return Middleware.run(lambda: find("ann@example.com"))


def code(failure: SqlFailure) -> str:
    return str(failure)
'''

# @implements API-1
CHECK = '''
import py_compile, sys, typing
site, app, database = sys.argv[1:]
sys.path[:0] = [site, app]
py_compile.compile(app + "/application.py", doraise=True)
import application, litedbmodel_runtime
assert litedbmodel_runtime.__file__.startswith(site), litedbmodel_runtime.__file__
for function in (application.find, application.under, application.run, application.code):
    typing.get_type_hints(function)
assert application.run(database).name == "Ann"
'''


# @verifies API-1-02
def test_a_model_of_the_user_compiles_against_the_published_package(tmp_path):
    listed = re.search(r"(?m)^packages = \[(.*)\]$", (PYTHON / "pyproject.toml").read_text())
    packages = re.findall(r'"([^"]+)"', listed.group(1))
    assert packages
    site, app = tmp_path / "site", tmp_path / "app"
    for package in packages:
        shutil.copytree(PYTHON / package, site / package, ignore=shutil.ignore_patterns("__pycache__"))
    (app / "orm_bench").mkdir(parents=True)
    for file in PYTHON.glob("orm_bench/*behaviors_sqlite*.py"):
        shutil.copy(file, app / "orm_bench")
    (app / "application.py").write_text(APPLICATION)
    database = str(tmp_path / "app.db")
    benchmark_database(database)

    ran = subprocess.run(
        [sys.executable, "-I", "-c", CHECK, str(site), str(app), database], capture_output=True, text=True
    )

    assert ran.returncode == 0, ran.stderr
