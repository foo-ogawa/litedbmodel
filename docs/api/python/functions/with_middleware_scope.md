[API](../README.md) / with\_middleware\_scope

# Function: with\_middleware\_scope()

```python
def with_middleware_scope(fn: Callable[[], _R], inherit: bool=True) -> _R
```

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

Run ``fn`` with an ISOLATED middleware registry (concurrent-request isolation, design §4). The
scope seeds a COPY of the currently-visible registry (so app-wide registrations remain in effect) —
copying ONLY the stack, so per-scope STATE starts EMPTY (the concurrent-isolation contract). Any
``use`` / per-request state inside ``fn`` mutates ONLY this scope; two concurrent
:func:`with_middleware_scope` bodies never see each other's middleware or state. ``inherit=False``
seeds an EMPTY registry instead. Restores the prior scope on exit (contextvars token reset), so it is
thread-safe by construction.

It is also the request's CONNECTION scope (see :func:`~litedbmodel_runtime.leaves.with_leaf_transport`):
the leaves and transactions inside share one connection per pool, returned when ``fn`` ends.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `fn` | `Callable[[], _R]` |  |
| `inherit?` | `bool` | **Default** `True` |

## Returns

`_R`

