[API](../README.md) / TransactionRolledBackError

# Class: TransactionRolledBackError

Defined in: [errors.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/errors.py)

The database rolled the transaction back when a statement in it failed, and the body went on: raised for
the next statement (MySQL, SQLite), or in place of the body's value. ``__cause__`` is the failure of that
statement; when that one is retryable (a deadlock), ``transaction()`` runs the body again as it does for the
failure itself. ``kind`` is ``transaction_rolled_back``.

``savepoint``: a savepoint would have kept the transaction (PostgreSQL).

## Extends

- `Exception`

## Constructors

### constructor

```python
def __init__(self, failure: BaseException, savepoint: bool=False) -> None
```

Defined in: [errors.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/errors.py)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `failure` | `BaseException` |  |
| `savepoint?` | `bool` | **Default** `False` |

#### Returns

`None`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="kind"></a> `kind` (static) | `'transaction_rolled_back'` |  | [errors.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/errors.py) |

