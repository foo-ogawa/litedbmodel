"""One write as a write leaf issues it (``check_write``, then ``run``) — for a test that writes SQL of its own."""

from __future__ import annotations

from typing import Any, Optional, Sequence

from litedbmodel_runtime.driver import RunInfo
from litedbmodel_runtime.exec_context import WRITE_INTENT, ExecutionContext, check_write, run


def run_guarded(
    ctx: ExecutionContext,
    sql: str,
    params: Sequence[Any],
    operation: str,
    model: Optional[str] = None,
) -> RunInfo:
    check_write(ctx, operation, model)
    return run(ctx, sql, params, WRITE_INTENT)
