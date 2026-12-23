"""litedbmodel v2 SCP — the steps of a statement that need its values, and the scope it runs in.

:mod:`litedbmodel_runtime.rt`, which a bc ``python-native`` module calls, takes these: the conditions that are not
skipped (:func:`dynamic_where`) and the encoding of a list (:func:`json_array`).

A generated module takes no driver argument: the execution context and the dialect come from the AMBIENT binding a
caller opens with :func:`with_leaf_transport` around its calls (the python form of go's ``BindLeafTransport`` / rust's
``with_ambient_context``). It is a ``contextvars`` binding: a concurrent scope sees its own, and a generated module's
parallel stage runs its workers in a copy of the caller's context, so they see it too.
"""

from __future__ import annotations

import json
import math
from typing import Any, List, Optional, Sequence, Tuple

from .dialect import to_dollar_placeholders
from .exec_context import Scope, current_scope, with_leaf_transport

__all__ = ["render_placeholders", "with_leaf_transport"]


def bound_scope() -> Scope:
    """The ambient scope, or a LOUD failure when no leaf transport is bound in it: a statement with no
    execution context has no connection to run on, and there is nothing else to fall back to."""
    scope = current_scope()
    if scope.ctx is None:
        raise LookupError(
            "scp leaf: a statement ran with no bound execution context — call the generated entry inside "
            "with_leaf_transport(ctx, dialect, fn)"
        )
    return scope


# ── the DYNAMIC (SKIP) WHERE: assembled at execution time ───────────────────────────────────────
#
# A SKIP predicate's presence is per-CALL, so the FINAL statement can only be determined here — which is
# also why the placeholder render runs AFTER this.
#
# Assembly is a CONCATENATION: the generator puts the WHERE in the statement, so it says whether the
# statement's head already ends in one (``lead``) and what follows it (``tail``). Nothing here scans the
# SQL. A scan took a NESTED statement's tail keyword for the outer statement's (#198), counted a QUOTED
# ``?`` the placeholder render skips (#202), and derived a byte offset that is not the same number in five
# languages.


# @implements FR-708
def dynamic_where(
    head: str,
    params: Sequence[Any],
    frags: Sequence[Tuple[bool, str, Sequence[Any]]],
    lead: str,
    tail: str,
    tail_params: Sequence[Any],
) -> Tuple[str, List[Any]]:
    """Assemble a statement with SKIP predicates: ``head``, the ``(skipped, sql, params)`` fragments that are
    not skipped — the first joined by ``lead``, the rest by ``AND`` — and ``tail``, with the params in that
    same order."""
    kept = [(frag_sql, frag_params) for skipped, frag_sql, frag_params in frags if not skipped]
    clause = "" if not kept else f" {lead} " + " AND ".join([frag_sql for frag_sql, _ in kept])
    return head + clause + tail, [*params, *[p for _, frag_params in kept for p in frag_params], *tail_params]


def json_array(values: Any) -> str:
    """A list param as the ONE JSON text a statement expands (``json_each`` / ``JSON_TABLE`` /
    ``json_array_elements``)."""
    return json.dumps(() if values is None else values, separators=(",", ":"), ensure_ascii=False)


def json_array_numbers(values: Any) -> str:
    """:func:`json_array` of a list with numbers, or of records or tuples with some, for MySQL. It rounds a fraction it reads
    out of JSON as a number, and reads an integer of more than 64 bits as another one, so they go as their texts. NaN and
    the infinities, which it cannot store, stay what no JSON text holds, and the statement fails."""
    if not values:
        return json_array(values)
    if isinstance(values[0], dict):
        return json_array(_records_for_mysql(values))
    if isinstance(values[0], (list, tuple)):
        columns = list(zip(*values))
        texts = [_texts_of_numbers(column) for column in columns]
        return json_array(values if texts == [None] * len(texts) else list(zip(*[t or c for t, c in zip(texts, columns)])))
    return json_array(_texts_of_numbers(values) or values)


def _records_for_mysql(rows: Sequence[Any]) -> Sequence[Any]:
    """The rows with the columns of numbers that need it as texts, column by column: most need none."""
    written: Any = None
    try:
        if sum(map(len, rows)) != len(rows) * len(rows[0]) or len(set().union(*rows)) != len(rows[0]):
            raise KeyError
        for name in rows[0]:
            if not isinstance(next((v for row in rows if (v := row[name]) is not None), None), (int, float)):
                continue
            texts = _texts_of_numbers([row[name] for row in rows])
            if texts is not None:
                written = written or [row.copy() for row in rows]
                for row, text in zip(written, texts):
                    row[name] = text
    except KeyError:  # the rows have not all the same columns
        return [{name: _number_text(value) for name, value in row.items()} for row in rows]
    return written or rows


def _texts_of_numbers(column: Sequence[Any]) -> Optional[List[Any]]:
    """The values of one column with :func:`_number_text` of each, or ``None`` when that changes none of them. The sum tells
    integers, floats and a NULL apart without a look at each value."""
    if not isinstance(next((v for v in column if v is not None), None), (int, float)):
        return None
    try:
        present, total = column, sum(column)
    except TypeError:
        present = [v for v in column if isinstance(v, (int, float))]
        total = sum(present)
    if isinstance(total, int):
        if -(2**63) <= min(present) and max(present) < 2**63:
            return None
    elif math.isfinite(total) and present is column:
        try:
            return list(map(float.__repr__, column))
        except TypeError:  # integers among them
            pass
    return [_number_text(v) for v in column]


def _number_text(value: Any) -> Any:
    if isinstance(value, float):
        return float.__repr__(value) if math.isfinite(value) else value
    return str(value) if isinstance(value, int) and not -(2**63) <= value < 2**63 else value


def render_placeholders(sql: str, dialect_name: str) -> str:
    """Render each placeholder ``?`` → the dialect placeholder form: PG ``$N``, MySQL/SQLite keep ``?``.

    Byte-for-byte port of the TS ``renderPlaceholders``: PostgreSQL rewrites each ``?`` to ``$1,
    $2, …`` left-to-right, skipping any ``?`` that is text (``driver.placeholder_positions``). MySQL/SQLite
    leave the text unchanged.
    """
    if dialect_name != "postgres":
        return sql
    return to_dollar_placeholders(sql)
