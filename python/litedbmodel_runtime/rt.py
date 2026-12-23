"""litedbmodel v2 SCP — what a generated module calls to run its statements and to read their cells.

A statement takes its SQL and its parameters as plain arguments and returns its rows as tuples, which the
generated module turns into its result in one pass::

    rows = rt.query(_SQL_N0, (email,), _COLUMNS_N0)
    for id, email, name in rows:
        if type(id) is not int:
            id = rt.to_int(id, "UserRow", "id", "int")
        ...

The connection — the bound driver, the open transaction, or the pool routing picks — comes from the ambient
scope :func:`~litedbmodel_runtime.leaves.with_leaf_transport` opened, read once per statement. A failure of the
driver is raised as it is; the generated module wraps it with the name of its step.

The generated module checks a cell's type in place and calls a ``to_*`` function only for a cell that is not
of that type, so these functions hold the conversions between what a driver returns and what a column declares,
and the failures.
"""

from __future__ import annotations

import json
from decimal import Decimal
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from . import exec_context
from .dialect import to_dollar_placeholders
from .driver import _scalar
from .errors import LimitExceededError, RowCountError
from .exec_context import ABSENT, READ_INTENT, WRITE_INTENT, StatementIntent, check_write_allowed, current_scope
from .leaves import bind_statement, bound_scope, dynamic_where, json_array

__all__ = [
    "BehaviorError",
    "bind_lists",
    "check_limit",
    "dynamic_where",
    "exactly_one",
    "execute",
    "json_array",
    "one_or_none",
    "query",
    "query_named",
    "to_bool",
    "to_bool_list",
    "to_decimal",
    "to_flag",
    "to_float",
    "to_float_list",
    "to_int",
    "to_int_list",
    "to_string",
    "to_string_list",
]


# ── Statements ────────────────────────────────────────────────────────────────


# @implements FR-103, CR-001
def query(
    sql: str, params: Sequence[Any], columns: Sequence[str], write: bool = False, db: Optional[str] = None
) -> Sequence[Tuple[Any, ...]]:
    """Run a row-returning statement whose SELECT / RETURNING list names ``columns`` in this order, and return
    its rows as tuples in that order. ``write`` ⇒ the statement writes (``… RETURNING``), so it runs on the
    writer, and only inside a transaction (:func:`~litedbmodel_runtime.exec_context.check_write_allowed`). ``db`` ⇒
    the named connection it runs on."""
    scope = current_scope()
    if write:
        if not scope.writable:
            check_write_allowed(bound_scope().bound)
        conn = scope.writes
    else:
        conn = scope.reads
    if conn is None or db is not None or exec_context.middleware_registered:
        return _fetch(sql, params, columns, None, write, db)
    if scope.dialect == "postgres":
        sql = to_dollar_placeholders(sql)
    return conn.fetch(sql, params, columns)


def query_named(
    sql: str, params: Sequence[Any], columns: Sequence[str], write: bool = False, db: Optional[str] = None
) -> Tuple[Sequence[Tuple[Any, ...]], Tuple[int, ...]]:
    """:func:`query` for a statement whose column order is not known when the module is generated (``SELECT *``,
    an authored text): the rows, and the position of each of ``columns`` in them, taken from this very result.
    A column the result does not have reads as :data:`~litedbmodel_runtime.exec_context.ABSENT`."""
    if write and not current_scope().writable:
        check_write_allowed(bound_scope().bound)
    names: List[str] = []
    rows = _fetch(sql, params, columns, names, write, db)
    at = {name: i for i, name in enumerate(names)}
    missing = len(names)
    if any([c not in at for c in columns]):
        rows = [(*row, ABSENT) for row in rows]
    return rows, tuple([at.get(c, missing) for c in columns])


def execute(sql: str, params: Sequence[Any], db: Optional[str] = None) -> Dict[str, int]:
    """Run a write that returns no rows, inside a transaction, and return its summary."""
    scope = current_scope()
    if not scope.writable:
        check_write_allowed(bound_scope().bound)
    conn = scope.writes
    if scope.dialect == "postgres":
        sql = to_dollar_placeholders(sql)
    if conn is None or db is not None or exec_context.middleware_registered:
        scope = bound_scope()
        info = exec_context.run(scope.ctx, sql, params, WRITE_INTENT if db is None else StatementIntent(True, db))
    else:
        info = conn.run(sql, params)
    return {"changes": info.changes, "lastInsertRowid": info.last_insert_rowid}


def _fetch(
    sql: str, params: Sequence[Any], columns: Sequence[str], names: Optional[List[str]], write: bool, db: Optional[str]
) -> Sequence[Tuple[Any, ...]]:
    """A row-returning statement through its context: a named connection, a middleware, or neither."""
    scope = bound_scope()
    if scope.dialect == "postgres":
        sql = to_dollar_placeholders(sql)
    intent = (WRITE_INTENT if write else READ_INTENT) if db is None else StatementIntent(write, db)
    return exec_context.fetch(scope.ctx, sql, params, columns, names, intent)


# @implements FR-101, FR-104
def one_or_none(rows: Sequence[Tuple[Any, ...]]) -> Optional[Tuple[Any, ...]]:
    """The row of a statement declared to return at most one, or ``None``."""
    if len(rows) > 1:
        raise RowCountError("expected at most 1 row, got more")
    return rows[0] if rows else None


# @implements FR-102, FR-104
def exactly_one(rows: Sequence[Tuple[Any, ...]]) -> Tuple[Any, ...]:
    """The row of a statement declared to return one."""
    if len(rows) != 1:
        raise RowCountError(
            "expected 1 row, got more" if rows else "expected 1 row, got none (the row may have been written)"
        )
    return rows[0]


# @implements FR-803
def check_limit(rows: Sequence[Tuple[Any, ...]], limit: int, model: Optional[str], relation: str) -> None:
    """The runaway cap of a relation's child fetch."""
    LimitExceededError.check(limit, len(rows), "relation", model, relation)


def bind_lists(sql: str, params: Sequence[Any]) -> Tuple[str, List[Any]]:
    """``sql`` / ``params`` of a statement that binds a list whose encoding is not known when the module is
    generated: a native array or the JSON text the statement expands, per the bound dialect."""
    return bind_statement(sql, params, bound_scope().dialect)


# ── Cells ─────────────────────────────────────────────────────────────────────


class BehaviorError(Exception):
    """A failure of a generated module: a stable ``code``, a ``message``, and the structured ``detail`` of
    scp-error.md "The Error Value" (None when the failure is not about a datum)."""

    def __init__(self, code: str, message: str, detail: Optional[Dict[str, Any]] = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.detail = detail


_INT64_MIN, _INT64_MAX = -(2**63), 2**63 - 1


def to_int(value: Any, model: str, field: str, expected: str) -> Optional[int]:
    """An integer column's cell. An integral float or Decimal is the same value in another class; an integer
    beyond 64 bits is a mismatch."""
    if type(value) is not int:
        if _is_absent(value, model, field, expected):
            return None
        if isinstance(value, float):
            integral = value.is_integer()
        else:
            integral = isinstance(value, Decimal) and value.is_finite() and value == value.to_integral_value()
        if not integral:
            raise _mismatch(value, model, field, expected)
        value = int(value)
    if _INT64_MIN <= value <= _INT64_MAX:
        return value
    raise _mismatch(value, model, field, expected)


def to_float(value: Any, model: str, field: str, expected: str) -> Optional[float]:
    """A float column's cell; an integer is widened."""
    if type(value) is int:
        return float(value)
    if _is_absent(value, model, field, expected):
        return None
    if isinstance(value, float):
        return value
    raise _mismatch(value, model, field, expected)


def to_string(value: Any, model: str, field: str, expected: str) -> Optional[str]:
    """A string column's cell that came as another class: the driver's object for a decimal, date/time, UUID,
    JSON or binary cell, as its text."""
    if _is_absent(value, model, field, expected):
        return None
    try:
        text = _scalar(value)
    except UnicodeDecodeError:
        text = None
    if isinstance(text, str):
        return text
    raise _mismatch(value, model, field, expected)


def to_bool(value: Any, model: str, field: str, expected: str) -> Optional[bool]:
    """A boolean column's cell where the database has a boolean type (PostgreSQL)."""
    if _is_absent(value, model, field, expected):
        return None
    raise _mismatch(value, model, field, expected)


def to_flag(value: Any, model: str, field: str, expected: str) -> Optional[bool]:
    """A boolean column's cell where the database stores an integer (MySQL, SQLite)."""
    if type(value) is int:
        return value != 0
    return to_bool(value, model, field, expected)


def to_decimal(value: Any, model: str, field: str, expected: str) -> Optional[str]:
    """A DECIMAL / NUMERIC or JSON column's cell where the database stores a number (SQLite): the text
    JavaScript's ``String(value)`` gives."""
    if type(value) is float:
        text = repr(value)
        if text[-2:] != ".0" and "e" not in text and "n" not in text:
            return text
        return _number_text(value, text)
    if type(value) is int:
        return str(value)
    if _is_absent(value, model, field, expected):
        return None
    raise _mismatch(value, model, field, expected)


def to_string_list(value: Any, model: str, field: str, expected: str) -> Optional[List[str]]:
    """An array column's cell (PostgreSQL) whose elements are text: text, decimals, times, UUIDs, JSON. The
    generated module calls the ``to_*_list`` functions for every cell but NULL; the list is a new one. An element
    that is NULL is not one of the declared type."""
    if not isinstance(value, list):
        return _not_a_list(value, model, field, expected)
    return [e if type(e) is str else _element(to_string, e, "string", value, model, field, expected) for e in value]


def to_int_list(value: Any, model: str, field: str, expected: str) -> Optional[List[int]]:
    """:func:`to_string_list` of integers."""
    if not isinstance(value, list):
        return _not_a_list(value, model, field, expected)
    return [e if type(e) is int else _element(to_int, e, "int", value, model, field, expected) for e in value]


def to_float_list(value: Any, model: str, field: str, expected: str) -> Optional[List[float]]:
    """:func:`to_string_list` of floats."""
    if not isinstance(value, list):
        return _not_a_list(value, model, field, expected)
    return [e if type(e) is float else _element(to_float, e, "float", value, model, field, expected) for e in value]


def to_bool_list(value: Any, model: str, field: str, expected: str) -> Optional[List[bool]]:
    """:func:`to_string_list` of booleans."""
    if not isinstance(value, list):
        return _not_a_list(value, model, field, expected)
    return [e if type(e) is bool else _element(to_bool, e, "bool", value, model, field, expected) for e in value]


def _element(
    convert: Callable[[Any, str, str, str], Any], e: Any, element: str, value: Any, model: str, field: str, expected: str
) -> Any:
    """An array's element that is not of the declared class yet. An array of arrays is not a list of elements."""
    if isinstance(e, list):
        raise _mismatch(value, model, field, expected)
    return convert(e, model, field, element)


def _not_a_list(value: Any, model: str, field: str, expected: str) -> None:
    if not _is_absent(value, model, field, expected):
        raise _mismatch(value, model, field, expected)


def _number_text(value: float, text: str) -> str:
    """``text`` — Python's ``repr``: the shortest digits that read back as ``value`` — as JavaScript writes
    them: no ``.0``, written out between 1e-6 and 1e21 and with an exponent outside."""
    if value == 0:
        return "0"
    if text.endswith(".0"):
        return text[:-2]
    if "n" in text:
        return {"inf": "Infinity", "-inf": "-Infinity", "nan": "NaN"}[text]
    mantissa, _, exponent = text.partition("e")
    if 1e-6 <= abs(value) < 1e21:
        return format(Decimal(text), "f")
    return f"{mantissa}e{int(exponent):+d}"


def _is_absent(value: Any, model: str, field: str, expected: str) -> bool:
    """Does the row lack this column? A nullable one then reads as NULL, any other is a failure."""
    if value is not ABSENT:
        return False
    if expected.startswith("opt("):
        return True
    raise BehaviorError(
        "MISSING_PROP",
        f"node '{model}': {field}: required field is absent",
        {"kind": "missingField", "model": model, "field": field, "expectedType": expected},
    )


# @implements FR-204
def _mismatch(value: Any, model: str, field: str, expected: str) -> BehaviorError:
    wire, raw = _described(value)
    return BehaviorError(
        "TYPE_MISMATCH",
        f"node '{model}': {field}: expected {expected}, got {wire}",
        {
            "kind": "typeMismatch",
            "model": model,
            "field": field,
            "expectedType": expected,
            "actualWireType": wire,
            "rawValue": raw,
        },
    )


def _described(value: Any) -> Tuple[str, str]:
    """The wire type and the text of a cell, for a failure's ``detail``."""
    try:
        value = _scalar(value)
    except UnicodeDecodeError:
        return "obj", repr(value)
    if value is None:
        return "null", "null"
    if isinstance(value, bool):
        return "bool", "true" if value else "false"
    if isinstance(value, int):
        return "int", repr(value)
    if isinstance(value, float):
        return "float", repr(value)
    if isinstance(value, str):
        return "string", value
    return "arr", json.dumps(value, ensure_ascii=False, sort_keys=True, default=str)
