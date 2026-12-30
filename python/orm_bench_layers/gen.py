"""The generated side: each operation is the generated function, called as an application calls it."""

from __future__ import annotations

from typing import Any, Callable, Dict

from litedbmodel_runtime import DBModel, Middleware
from orm_bench import behaviors_mysql
from orm_bench import behaviors_postgres as full

from . import flat, replay

# Layer 1: the module of benchmark/layers/flat.ts, whose statement leaves answer from memory.
flat._bc_leaf_query, flat._bc_leaf_write_sql, flat._bc_leaf_writable = replay.query, replay.write_sql, lambda _call, _db: 0

# @implements BENCH-2
_email = replay.input_of("findUnique")["email"]
# @implements BENCH-2
_created = replay.input_of("create")
# @implements BENCH-2
_rows = replay.input_of("createMany")["rows"]


# @implements BENCH-2
def layer1() -> Dict[str, Callable[[], Any]]:
    rows = [flat.NewUser(**r) for r in _rows]
    return {
        "findUnique": lambda: flat.find_unique(email=_email),
        "findAll": lambda: flat.find_all(),
        "create": lambda: flat.create(email=_created["email"], name=_created["name"]),
        "createMany": lambda: flat.create_many(rows=rows),
    }


# @implements BENCH-2
def _with_relations(users: Any) -> Any:
    """``users``, after the relations of every row were read, as the application that asked for them does."""
    for user in users:
        for post in user.posts:
            post.comments
    return users


# @implements BENCH-2
def layer2() -> Dict[str, Callable[[], Any]]:
    DBModel.set_config({"driver": "postgres", "database": "replay"})
    rows = [full.NewUser(**r) for r in _rows]
    create = lambda: full.create(email=_created["email"], name=_created["name"])  # noqa: E731
    create_many = lambda: full.create_many(rows=rows)  # noqa: E731
    return {
        "findUnique": lambda: Middleware.run(lambda: full.find_unique(email=_email)),
        "findAll": lambda: Middleware.run(full.find_all),
        "nestedRelations": lambda: Middleware.run(lambda: _with_relations(full.nested_relations(parents=100))),
        "compositeRelations": lambda: Middleware.run(lambda: _with_relations(full.composite_relations(parents=100))),
        "create": lambda: Middleware.run(lambda: DBModel.transaction(create)),
        "createMany": lambda: Middleware.run(lambda: DBModel.transaction(create_many)),
    }


# @implements BENCH-2
def mysql() -> Dict[str, Callable[[], Any]]:
    """Layer 2 on MySQL."""
    DBModel.set_config({"driver": "mysql", "database": "replay"})
    created = replay.input_of("nestedCreate")
    nested_create = lambda: behaviors_mysql.nested_create(email=created["email"], name=created["name"], title=created["title"])  # noqa: E731
    return {"nestedCreate": lambda: Middleware.run(lambda: DBModel.transaction(nested_create))}
