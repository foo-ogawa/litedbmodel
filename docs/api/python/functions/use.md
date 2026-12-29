[API](../README.md) / use

# Function: use()

```python
def use(mw: Any) -> Callable[[], None]
```

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

Register a :func:`create_middleware` handle (or a raw :class:`MiddlewareDescriptor`) — v1
``DBModel.use``. Returns an un-register fn.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `mw` | `Any` |

## Returns

`Callable[[], None]`

