[API](../README.md) / Logger

# Function: Logger()

```python
def Logger(sink: Optional[Callable[[LogEntry], None]]=None, console: bool=False, now: Optional[Callable[[], float]]=None) -> MiddlewareHandle
```

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

The standard **Logger middleware** (design §4): a
SQL-level hook that records the SQL, its params, and the wall-clock ms each statement takes. Every
statement through the seam — read, write, relation-batch, AND tx-control (the runtime BEGIN / COMMIT
/ ROLLBACK / isolation SET a ``transaction()`` brackets) — is logged (it is an ``execute``-level
hook). Register it with :func:`use`: ``use(Logger(sink=...))``. Timing brackets the
``next`` call, so it measures the connection execute (chain remainder included), NOT just the log call.

The per-scope log history lives on the handle's ``state()['entries']`` (v1
``getCurrentContext().getLogs()``), so concurrent requests each collect their OWN entries
(contextvars-isolated). Outside a :func:`with_middleware_scope` no entry is kept; ``sink`` still sees
each one. ``now`` is an injectable clock (tests); defaults to a monotonic ms clock.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sink?` | `Optional[Callable[[`[`LogEntry`](../classes/LogEntry.md)`], None]]` | **Default** `None` |
| `console?` | `bool` | **Default** `False` |
| `now?` | `Optional[Callable[[], float]]` | **Default** `None` |

## Returns

[`MiddlewareHandle`](../classes/MiddlewareHandle.md)

