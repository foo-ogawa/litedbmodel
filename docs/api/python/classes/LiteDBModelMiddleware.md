[API](../README.md) / LiteDBModelMiddleware

# Class: LiteDBModelMiddleware

Defined in: [asgi.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/asgi.py)

Run each ``http`` / ``websocket`` connection of the wrapped ASGI app inside one connection scope.
Other scope types (``lifespan``) pass through. A statement still running after the scope ended (a client
that went away) runs on a connection of its own, from the writer when the scope had used it.

## Constructors

### constructor

```python
def __init__(self, app: Callable[[Scope, Receive, Send], Awaitable[None]]) -> None
```

Defined in: [asgi.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/asgi.py)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `app` | `Callable[[Scope, Receive, Send], Awaitable[None]]` |

#### Returns

`None`

