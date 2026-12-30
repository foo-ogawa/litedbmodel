"""The Python cell of the layered bench: ``python,<layer>,<op>,<side>,<ns>,<allocs>,<bytes>`` per line. The allocations are
the blocks a result holds; the bytes, the peak of the memory traced over the call.

Usage: ``python -m orm_bench_layers.main``
"""

from __future__ import annotations

import gc
import statistics
import time
import tracemalloc
from dataclasses import asdict, is_dataclass
from typing import Any, Callable, List, Tuple

from . import gen, hand, replay

# @implements BENCH-2
ROUNDS = 21
# @implements BENCH-2
BATCH_NS = 10_000_000


# @implements BENCH-2
def timed(call: Callable[[], Any], n: int) -> float:
    start = time.perf_counter_ns()
    for _ in range(n):
        call()
    return (time.perf_counter_ns() - start) / n


# @implements BENCH-2
def traced(call: Callable[[], Any]) -> Tuple[int, int]:
    gc.collect()
    tracemalloc.start()
    before, _ = tracemalloc.get_traced_memory()
    result = call()
    _, peak = tracemalloc.get_traced_memory()
    blocks = sum(s.count for s in tracemalloc.take_snapshot().statistics("filename"))
    tracemalloc.stop()
    del result
    return blocks, peak - before


# @implements BENCH-2
def plain(result: Any, levels: int = 0) -> Any:
    """A result as plain values, with ``levels`` of relations, one in another."""
    if isinstance(result, list):
        return [plain(r, levels) for r in result]
    if not is_dataclass(result):
        return result
    children = [name for name in ("posts", "comments") if levels > 0 and hasattr(result, name)]
    return {**asdict(result), **{name: plain(getattr(result, name), levels - 1) for name in children}}


# @implements BENCH-2
def main() -> None:
    # The two of a row are made as it is run: each generated side configures the database.
    for layer, *makers in ((1, gen.layer1, hand.layer1), (2, gen.layer2, hand.layer2), (2, gen.mysql, hand.mysql)):
        sides = [make() for make in makers]
        for op in sides[0]:
            calls = [side[op] for side in sides]
            seen: List[Any] = []
            for call in calls:
                result = plain(call(), 2 if op.endswith("Relations") else 0)
                seen.append([result, list(replay.sent[0] or [])])
            assert seen[0] == seen[1], f"layer {layer} {op}: the two sides differ"
            counts = [max(1, round(BATCH_NS / timed(call, max(1, round(BATCH_NS / timed(call, 1)))))) for call in calls]
            ns: List[List[float]] = [[], []]
            for _ in range(ROUNDS):
                for s in (0, 1):
                    ns[s].append(timed(calls[s], counts[s]))
            for s, side in enumerate(("generated", "hand")):
                blocks, peak = traced(calls[s])
                print(f"python,{layer},{op},{side},{statistics.median(ns[s]):.1f},{blocks},{peak}", flush=True)


# @implements BENCH-2
if __name__ == "__main__":
    main()
