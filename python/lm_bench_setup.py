"""Load the ONE cross-lang ORM-bench seed SSoT — benchmark/crosslang/.setup/<dialect>.json, emitted
from orm-domain.ts by emit-setup.ts — for BOTH python bench cells (orm_bench + orm_bench_sdk). No
python cell hand-writes a schema or seed: each applies ``schema`` once at open and ``delete``+``insert``
(the canonical 110-user fixture, literal SQL) per op. This is the single python-side reader of the JSON.
"""

from __future__ import annotations

import json
import zlib
import os
from typing import Any, Dict, List, Optional


# @implements BENCH-1
def load(dialect: str) -> Dict[str, Any]:
    """Return the dialect's setup doc. Besides the fixture (``schema``/``delete``/``insert``, literal
    SQL) it carries what every cell must agree on: ``ops`` (the statements the GENERATED module issues,
    captured at the runtime seam), ``inputs`` (the values each op binds, from the axis SSoT),
    ``recover`` (the MySQL RETURNING recovery, derived from the captured write by the library's own
    ``buildMysqlReselect``) and ``batchColumns`` (each batch statement's own column list). The path is
    anchored to this file (repo-root-relative), so it resolves regardless of the cwd."""
    here = os.path.dirname(os.path.abspath(__file__))  # <repo>/python
    root = os.path.dirname(here)  # <repo>
    path = os.path.join(root, "benchmark", "crosslang", ".setup", f"{dialect}.json")
    with open(path, encoding="utf-8") as f:
        doc = json.load(f)
    return doc


# @implements BENCH-1
def connection_args(dialect: str, database: str = "dbname") -> Dict[str, Any]:
    """Where the server of a dialect is, from the TEST_* variables: the arguments of a ``connect``, which calls the database
    ``database``."""
    of, port, host, name = ("TEST_DB", "5433", "localhost", "TEST_DB_NAME") if dialect == "postgres" else ("TEST_MYSQL", "3307", "127.0.0.1", "TEST_MYSQL_DB")
    return {
        "host": os.environ.get(f"{of}_HOST", host),
        "port": int(os.environ.get(f"{of}_PORT", port)),
        "user": os.environ.get(f"{of}_USER", "testuser"),
        "password": os.environ.get(f"{of}_PASSWORD", "testpass"),
        database: os.environ.get(name, "testdb"),
    }


# @implements BENCH-1
def _resolve_it(value: Any, it: int) -> Any:
    """Substitute ``{it}`` — the ONE token the artifact carries — in every string of an input value."""
    if isinstance(value, str):
        return value.replace("{it}", str(it))
    if isinstance(value, list):
        if isinstance(value[0], int):  # a list of numbers has one for each iteration
            return value[(it - 1) % len(value)]
        return [_resolve_it(v, it) for v in value]
    if isinstance(value, dict):
        return {k: _resolve_it(v, it) for k, v in value.items()}
    return value


# @implements BENCH-1
def op_input(doc: Dict[str, Any], op: str, it: int) -> Dict[str, Any]:
    """The values ``op`` binds at iteration ``it``, keyed by the parameter names the authored
    ``@behavior`` declares. Declared in benchmark/crosslang/contract.ts and read here so neither python
    cell spells one out — two cells binding different values do different work even on identical SQL."""
    declared = doc.get("inputs", {}).get(op)
    if declared is None:
        raise KeyError(f".setup/{doc['dialect']}.json declares no inputs for op {op!r}")
    return {name: _resolve_it(value, it) for name, value in declared.items()}


# Every column a read of the bench returns, in the order a row is written into its digest.
# @implements BENCH-1
_DIGEST_COLUMNS = ("tenant_id", "id", "comment_id", "post_id", "user_id", "email", "name", "title", "content", "published", "author_id", "body", "created_at")


# @implements BENCH-1
def digest(result: Any, levels: int = 2) -> str:
    """The CRC-32 of what a read returned: a line for each row (``name=value``, tab-separated, ``\\N`` for a NULL), followed by
    those of its relations. Each list is sorted, for a read may leave the order of equal rows to the database. Every cell of
    every language prints it in its proof line, so run-cells.sh sees that all returned the same values, each under its parent.
    ``levels`` is how many relations, one in another, the read has."""

    def text(row: Any, levels: int) -> str:
        if row is None:
            return ""
        if isinstance(row, list):
            return "".join(sorted(text(r, levels) for r in row))
        cells = [(c.replace("_", ""), getattr(row, c)) for c in _DIGEST_COLUMNS if hasattr(row, c)]
        line = "\t".join(f"{name}={chr(92) + 'N' if v is None else v}" for name, v in cells)
        relations = [getattr(row, name, None) for name in ("posts", "comments")] if levels > 0 else []
        return line + "\n" + "".join(text(rows, levels - 1) for rows in relations)

    return f"{zlib.crc32(text(result, levels).encode()):08x}"


# @implements BENCH-1
def written_digest(lines: List[str]) -> str:
    """The CRC-32 of what a write left in the database: the lines the ``written`` statement of the setup doc reads, sorted."""
    return f"{zlib.crc32(''.join(sorted(line + chr(10) for line in lines)).encode()):08x}"


# @implements BENCH-1
def recovery(doc: Dict[str, Any], op: str, index: int) -> Optional[Dict[str, Any]]:
    """Statement ``index``'s MySQL RETURNING recovery, or None where the database executes the declared
    RETURNING itself (every PostgreSQL and SQLite statement, and most MySQL ones)."""
    entries = doc.get("recover", {}).get(op) or []
    return entries[index] if index < len(entries) else None


# @implements BENCH-1
def batch_columns(doc: Dict[str, Any], op: str) -> List[str]:
    """The columns ``op``'s batch statement reads, in its own order — a HARD failure when absent, since
    binding a batch write without the statement's column order is exactly the guess this removes."""
    cols = doc.get("batchColumns", {}).get(op)
    if cols is None:
        raise KeyError(f".setup/{doc['dialect']}.json declares no batchColumns for op {op!r}")
    return cols
