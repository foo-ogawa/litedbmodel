"""The rows of a statement, as they pass from a driver to a middleware and to the function that reads them."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, Iterator, List, Optional, Sequence


# @implements GEN-17
@dataclass(slots=True)
class WireRows:
    """The names of the columns once, and each row a sequence of values. It is read as a list of dicts too."""

    names: Sequence[str]
    rows: Sequence[Sequence[Any]]

    # @implements GEN-17
    def __len__(self) -> int:
        return len(self.rows)

    # @implements GEN-17
    def __iter__(self) -> Iterator[Dict[str, Any]]:
        for row in self.rows:
            yield dict(zip(self.names, row))


# @implements GEN-17
def wire_rows(rows: Any) -> WireRows:
    """``rows`` as :class:`WireRows`; a list of dicts takes every column any row has (absent ⇒ ``None``)."""
    if isinstance(rows, WireRows):
        return rows
    names = list(dict.fromkeys([name for row in rows for name in row]))
    return WireRows(names, [[row.get(name) for name in names] for row in rows])


# @implements GEN-17
def positions(rows: WireRows, cols: Sequence[str]) -> List[Optional[int]]:
    """Where each of ``cols`` is in a row, ``None`` for a column the rows do not have. Of two columns of one name
    the later one is the value."""
    at = {name: i for i, name in enumerate(rows.names)}
    return [at.get(col) for col in cols]
