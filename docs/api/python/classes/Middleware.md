[API](../README.md) / Middleware

# Class: Middleware

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

The request-scope entry point of a batch or a queue worker (
a request of a web application is a scope already, see :mod:`litedbmodel_runtime.web`).

## Methods

### run()

```python
def run(fn: Callable[[], _R]) -> _R
```

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

Run ``fn`` as ONE request: its SQL shares one connection per pool and the per-request middleware
state is isolated (:func:`with_middleware_scope`); the connections return when ``fn`` ends. Once a
database's writer was used (a transaction, ``with_writer``, a write), the later reads of that database
stay on the writer until the scope ends.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `fn` | `Callable[[], _R]` |

#### Returns

`_R`

