"""The answers of ``benchmark/layers/.rows.json``, as the leaves of the generated code get them (layer 1) and as
``psycopg`` or ``pymysql`` gives them (layer 2; both sides read a timestamp as its text)."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List, Sequence

from litedbmodel_runtime._rows import WireRows

# @implements BENCH-2
_ANSWERS = json.loads((Path(__file__).parents[2] / "benchmark/layers/.rows.json").read_text())
# @implements BENCH-2
_OPS = {**_ANSWERS["ops"], **_ANSWERS["mysql"]["ops"]}
# @implements BENCH-2
OPS: List[str] = list(_ANSWERS["ops"])


# @implements BENCH-2
def input_of(op: str) -> Dict[str, Any]:
    return _OPS[op]["input"]


# @implements BENCH-2
def texts(op: str) -> List[str]:
    """The statements of an operation, as the generated code has them."""
    return [s["sql"] for s in _OPS[op]["statements"]]


# @implements BENCH-2
def pyformat(sql: str) -> str:
    return sql.replace("%", "%%").replace("?", "%s")


# @implements BENCH-2
class _Answer:
    __slots__ = ("wire", "positions", "description", "affected")

    # @implements BENCH-2
    def __init__(self, columns: Sequence[str], rows: List[tuple], affected: int) -> None:
        self.wire = WireRows(columns, rows)
        self.positions = list(range(len(columns)))
        self.description = [(name,) for name in columns]
        self.affected = affected


# @implements BENCH-2
_answers = {"BEGIN": _Answer([], [], 0), "COMMIT": _Answer([], [], 0), "ROLLBACK": _Answer([], [], 0)}
# @implements BENCH-2
for _op in _OPS.values():
    for _s in _op["statements"]:
        _answers[_s["sql"]] = _answers[pyformat(_s["sql"])] = _Answer(
            [c["name"] for c in _s["columns"]], [tuple(r) for r in _s["rows"]], _s["affected"]
        )

# @implements BENCH-2
sent: List[Any] = [None]  # the parameters of the last statement that had any


# @implements BENCH-2
def read(sql: str, params: List[Any]) -> List[tuple]:
    if params:
        sent[0] = params
    return _answers[sql].wire.rows


# @implements BENCH-2
def write(sql: str, params: List[Any]) -> int:
    sent[0] = params
    return _answers[sql].affected


# The statement leaves of layer 1, called as the generated code calls them: each does what `read` and `write` do for the
# hand-written side, in one call as they are. The positions of the columns are made once, here: layer 1 is the generated
# code alone, and the leaf of the library, which makes them on every call, is in layer 2.
# @implements BENCH-2
def query(sql: str, params: List[Any], _call: str, _lead: str, _at: int, _params_at: int, _opts: Any, _fields: Any, make: Any) -> List[Any]:
    if params:
        sent[0] = params
    answer = _answers[sql]
    return make(answer.wire.rows, answer.positions)


# @implements BENCH-2
def write_sql(sql: str, params: List[Any], _call: str, _lead: str, _at: int, _params_at: int, _opts: Any) -> int:
    sent[0] = params
    return _answers[sql].affected


# @implements BENCH-2
class _Cursor:
    __slots__ = ("_answer",)

    # @implements BENCH-2
    def execute(self, sql: str, params: Sequence[Any] = ()) -> "_Cursor":
        if params:
            sent[0] = params
        self._answer = _answers[sql]
        return self

    # @implements BENCH-2
    @property
    def description(self) -> List[tuple]:
        return self._answer.description

    # @implements BENCH-2
    @property
    def rowcount(self) -> int:
        return self._answer.affected

    # @implements BENCH-2
    def fetchall(self) -> List[tuple]:
        return list(self._answer.wire.rows)

    # @implements BENCH-2
    def fetchone(self) -> Any:
        rows = self._answer.wire.rows
        return rows[0] if rows else None

    # @implements BENCH-2
    def close(self) -> None:
        pass


# @implements BENCH-2
class _Connection:
    # @implements BENCH-2
    def cursor(self) -> _Cursor:
        return _Cursor()

    # @implements BENCH-2
    def execute(self, sql: str, params: Sequence[Any] = ()) -> _Cursor:
        return _Cursor().execute(sql, params)

    # @implements BENCH-2
    def close(self) -> None:
        pass


# @implements BENCH-2
def connect(**_: Any) -> _Connection:
    return _Connection()


# @implements BENCH-2
class _MysqlCursor(_Cursor):
    __slots__ = ()
    lastrowid = _ANSWERS["mysql"]["insertId"]


# @implements BENCH-2
class _MysqlConnection(_Connection):
    # @implements BENCH-2
    def cursor(self) -> _MysqlCursor:
        return _MysqlCursor()


# @implements BENCH-2
def connect_mysql(**_: Any) -> _MysqlConnection:
    return _MysqlConnection()


# @implements BENCH-2
sys.modules["psycopg"] = SimpleNamespace(connect=connect)  # type: ignore[assignment]
sys.modules["pymysql"] = SimpleNamespace(connect=connect_mysql)  # type: ignore[assignment]
sys.modules["pymysql.constants"] = SimpleNamespace(CLIENT=SimpleNamespace(FOUND_ROWS=2))  # type: ignore[assignment]
