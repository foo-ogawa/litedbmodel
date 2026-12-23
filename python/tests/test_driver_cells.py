"""#363 — the live driver's cell canonicalization (``driver._scalar``) keeps every cell's exact value.

psycopg (NUMERIC / BYTEA) and PyMySQL (DECIMAL / BINARY) hand those cells back as ``decimal.Decimal`` /
``bytes``. Rounding a Decimal through ``float``, or decoding bytes with ``errors='replace'``, gives two different
rows ONE key, and one parent the children of both. The rows here come through the real pooled-row path
(``_conn_all`` → ``_scalar``) from a DB-API cursor shaped like those drivers.
"""

from __future__ import annotations

from decimal import Decimal

import pytest

from litedbmodel_runtime.driver import _conn_all


class _Cursor:
    """A DB-API cursor returning scripted rows, as psycopg / PyMySQL return NUMERIC and BYTEA cells."""

    def __init__(self, conn: "_Conn") -> None:
        self._conn = conn
        self.description = None
        self._rows: list = []

    def execute(self, sql, params) -> None:
        self._conn.sent.append(params)
        cols, rows = self._conn.script.pop(0)
        self.description = [(c,) for c in cols]
        self._rows = rows

    def fetchall(self) -> list:
        return self._rows

    def close(self) -> None:
        pass


class _Conn:
    def __init__(self, *script) -> None:
        self.script = list(script)
        self.sent: list = []

    def cursor(self) -> _Cursor:
        return _Cursor(self)


def _rows(conn: _Conn, sql: str = "SELECT 1"):
    return _conn_all(conn, sql, [], lambda s: s, False)


def test_decimal_cells_round_trip_exactly() -> None:
    rows = _rows(
        _Conn(
            (
                ["a", "b", "c", "d"],
                [(Decimal("9007199254740993"), Decimal("12345.123456789012345678"), Decimal("1E-7"), Decimal("NaN"))],
            )
        )
    )
    assert rows == [{"a": "9007199254740993", "b": "12345.123456789012345678", "c": "0.0000001", "d": "NaN"}]


def test_bytes_cell_decodes_strictly() -> None:
    assert _rows(_Conn((["k"], [(b"\xe3\x81\x82k",)]))) == [{"k": "あk"}]
    # 'replace' turned this truncated sequence into the U+FFFD that a VALID cell `\xef\xbf\xbdk` spells too.
    with pytest.raises(UnicodeDecodeError):
        _rows(_Conn((["k"], [(b"\xf0\x90\x80k",)])))
