[API](../README.md) / SqlOutsideScopeError

# Class: SqlOutsideScopeError

Defined in: [tx_options.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/tx_options.py)

A SQL statement issued OUTSIDE a request scope. Every statement runs on its request scope's
connection, so one with no scope has no connection to run on. A request of Starlette, FastAPI, Django or
Flask is one from ``DBModel.set_config`` on. ONE line opens it elsewhere: ``app = LiteDBModelMiddleware(app)``
at start-up for another ASGI application; for a batch or a queue worker, wrap the unit of work in
``Middleware.run(fn)``. Carries a
stable ``kind``, like :class:`WriteOutsideTransactionError`.

## Extends

- `Exception`

## Constructors

### constructor

```python
def __init__(self) -> None
```

Defined in: [tx_options.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/tx_options.py)

#### Returns

`None`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="kind"></a> `kind` (static) | `'sql_outside_scope'` |  | [tx_options.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/tx_options.py) |

