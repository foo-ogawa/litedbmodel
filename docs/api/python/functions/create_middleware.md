[API](../README.md) / create\_middleware

# Function: create\_middleware()

```python
def create_middleware(config: Optional[MiddlewareConfig]=None, *, state: Optional[Any]=None, execute: Optional[Callable[..., Any]]=None, **methods: Callable[..., Any]) -> MiddlewareHandle
```

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

Build a :class:`MiddlewareHandle` from a v1-shaped config (v1 ``createMiddleware`` parity). Accepts
EITHER a :class:`MiddlewareConfig` OR keyword args (``state=`` / ``execute=`` / the method hook of each
key). Each hook is passed the CURRENT execution scope's state instance as its FIRST argument (a
fresh :func:`copy.deepcopy` of ``state`` per scope, contextvars-isolated — the Python analogue of the
TS ``this``-bound state). The ``execute`` hook is adapted from the config's ``(state, next, sql,
params)`` shape to the seam's ``(sql, params, next)`` order.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `config?` | `Optional[MiddlewareConfig]` | **Default** `None` |
| `state?` | `Optional[Any]` | **Default** `None` |
| `execute?` | `Optional[Callable[..., Any]]` | **Default** `None` |
| `...**methods` | `Callable[..., Any]` |  |

## Returns

[`MiddlewareHandle`](../classes/MiddlewareHandle.md)

