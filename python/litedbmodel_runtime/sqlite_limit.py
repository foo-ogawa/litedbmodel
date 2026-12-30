"""The ``query_timeout`` of a SQLite connection: the server of PostgreSQL and MySQL stops a statement over it, and here
SQLite's progress handler does, which interrupts the statement as it runs, its rows included. Transaction control has no
limit."""

from __future__ import annotations

import math
import re
import sqlite3
import time
from typing import Any

# @implements TX-6-1
_TRANSACTION_CONTROL = re.compile(r"\s*(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b", re.IGNORECASE)
#: The virtual-machine instructions between two looks at the clock: about ten microseconds of work. A long scan takes
#: about 1 % longer and a statement about 0.5 µs, and a statement stops within a millisecond of its limit.
# @implements TX-6-1
_INSTRUCTIONS = 1000


# @implements TX-6-1
class _LimitedCursor(sqlite3.Cursor):
    def execute(self, sql: str, *args: Any) -> "_LimitedCursor":
        self.connection._start(sql)
        return super().execute(sql, *args)

    def executemany(self, sql: str, *args: Any) -> "_LimitedCursor":
        self.connection._start(sql)
        return super().executemany(sql, *args)


# @implements TX-6-1
class _LimitedConnection(sqlite3.Connection):
    _limit = math.inf
    _deadline = math.inf

    def _start(self, sql: str) -> None:
        self._deadline = math.inf if _TRANSACTION_CONTROL.match(sql) else time.monotonic() + self._limit

    def cursor(self, factory: type = _LimitedCursor) -> Any:
        return super().cursor(factory)

    # ``sqlite3``'s own ``execute`` and ``executemany`` do not go through ``cursor``.
    def execute(self, sql: str, *args: Any) -> Any:
        return self.cursor().execute(sql, *args)

    def executemany(self, sql: str, *args: Any) -> Any:
        return self.cursor().executemany(sql, *args)

    def commit(self) -> None:
        self._deadline = math.inf
        super().commit()

    def rollback(self) -> None:
        self._deadline = math.inf
        super().rollback()


# @implements TX-6-1
def connect(database: str, query_timeout_millis: int) -> sqlite3.Connection:
    """``sqlite3.connect`` with ``query_timeout_millis`` (0: none) as the limit of each statement. The wait for a lock is
    not longer than the limit."""
    if query_timeout_millis <= 0:
        return sqlite3.connect(database, check_same_thread=False)
    limit = query_timeout_millis / 1000.0
    conn = sqlite3.connect(database, check_same_thread=False, factory=_LimitedConnection, timeout=min(5.0, limit))
    conn._limit = limit
    conn.set_progress_handler(lambda: time.monotonic() > conn._deadline, _INSTRUCTIONS)
    return conn
