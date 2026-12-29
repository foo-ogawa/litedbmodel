[API](../README.md) / TransactionClosedError

# Class: TransactionClosedError

Defined in: [errors.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/errors.py)

A statement was issued on a transaction's connection AFTER the transaction settled (Python
counterpart of the TS ``TransactionClosedError``, #330 defect 3). The connection has already been
returned to the pool (or destroyed), so running the statement would hit a connection that now belongs
to another caller. Typically a statement started inside the transaction body (e.g. on a thread) that
was not awaited/joined before the body returned.

``.name`` mirrors the JS ``Error.name`` like :class:`LimitExceededError`.

## Extends

- `Exception`

## Constructors

### constructor

```python
def __init__(self, unfinished: bool=False) -> None
```

Defined in: [errors.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/errors.py)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `unfinished?` | `bool` | **Default** `False` |

#### Returns

`None`

