[API](../README.md) / clear\_middlewares

# Function: clear\_middlewares()

```python
def clear_middlewares() -> None
```

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

Take off every middleware registered outside a scope. A scope that is open keeps the ones it started with until it
ends. One middleware is taken off by the function :func:`use` returned.

## Returns

`None`

