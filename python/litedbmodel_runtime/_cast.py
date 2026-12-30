"""The columns a statement's rows declare as a type their database has no value of (the TS ``CastColumns``): MySQL and
SQLite store a BOOLEAN as ``0`` / ``1``, SQLite a DECIMAL as an integer or a float. They are read as that type here.
A ``passthrough`` column is read as text: its bytes as base64, any other value as the database's text of it."""

from __future__ import annotations

import base64
import math
import re
from decimal import Decimal
from typing import Any, Mapping

from ._rows import WireRows, positions, wire_rows


# @implements GEN-12, COL-8
def cast_columns(rows: Any, cast: Mapping[str, Any]) -> WireRows:
    """``rows`` with ``cast["bool"]``'s columns as bools, ``cast["text"]``'s as decimal text and
    ``cast["passthrough"]``'s as text."""
    rows = wire_rows(rows)
    casts = [
        (at, convert)
        for kind, convert in (("bool", _bool), ("text", _text), ("passthrough", _passthrough))
        for at in positions(rows, cast.get(kind) or ())
        if at is not None
    ]
    out = [list(row) for row in rows.rows]
    for at, convert in casts:
        for row in out:
            row[at] = convert(row[at])
    return WireRows(rows.names, out)


# @implements GEN-12, COL-8
def _bool(v: Any) -> Any:
    return v == 1 if type(v) is int and 0 <= v <= 1 else v


# @implements GEN-12, COL-8
def _text(v: Any) -> Any:
    if type(v) is int:
        return str(v)
    if type(v) is not float:
        return v
    text = repr(v)
    if "e" in text:
        text = format(Decimal(text), "f")
    return text.removesuffix(".0")


# @implements GEN-12
def _passthrough(v: Any) -> Any:
    """Bytes as their base64 text, a PostgreSQL boolean as ``t`` / ``f``, a number as its decimal text; any other
    value (the database's text) as it is."""
    if isinstance(v, (bytes, bytearray, memoryview)):
        return base64.b64encode(v).decode("ascii")
    if type(v) is bool:
        return "t" if v else "f"
    return _text(v)


_NUMERAL = re.compile(r"[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?", re.ASCII | re.IGNORECASE)


# @implements COL-4, GEN-11
def numeral(text: str) -> str:
    """The ``numeral`` leaf: ``text``, given for a DECIMAL column, as it is. One that writes no number fails: MySQL and
    SQLite would take it for another value."""
    if _NUMERAL.fullmatch(text) is None:
        raise ValueError("litedbmodel numeral: expected a text that writes a number, got another text")
    return text


# @implements GEN-12-5
def hex_text(text: str) -> str:
    """The ``hexText`` leaf: the bytes of a base64 text, in hex."""
    try:
        found = base64.b64decode(text, validate=True)
    except ValueError:
        found = None
    if found is None or base64.b64encode(found).decode("ascii") != text:
        raise ValueError("litedbmodel hexText: expected base64 text, got a string of another form")
    return found.hex()


# @implements COND-12, GEN-4
def number_text(value: float) -> str:
    """The ``numberText`` leaf: a number as JavaScript writes it."""
    if not math.isfinite(value):
        return "NaN" if math.isnan(value) else "Infinity" if value > 0 else "-Infinity"
    if value == 0:
        return "0"
    text = repr(float(value))
    if 1e-6 <= abs(value) < 1e21:
        return format(Decimal(text), "f").removesuffix(".0")
    digits, _, exponent = text.partition("e")
    return f"{digits}e{int(exponent):+d}"


# @implements GEN-12-5, GEN-13
def text_of_hex(text: str) -> str:
    """The base64 text :func:`hex_text` wrote in hex."""
    return base64.b64encode(bytes.fromhex(text)).decode("ascii")
