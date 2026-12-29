[API](../README.md) / WriteOutsideTransactionError

# Class: WriteOutsideTransactionError

Defined in: [tx_options.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/tx_options.py)

The write=tx guard error: a write issued OUTSIDE a :func:`transaction` boundary. Mirrors v1
``WriteOutsideTransactionError`` (the TS / rust / go analogue). Carries a stable ``kind`` so the
runtime surfaces it uniformly.

## Extends

- `Exception`

## Constructors

### constructor

```python
def __init__(self, operation: str, model: Optional[str]=None, ended: bool=False) -> None
```

Defined in: [tx_options.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/tx_options.py)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `operation` | `str` |  |
| `model?` | `Optional[str]` | **Default** `None` |
| `ended?` | `bool` | **Default** `False` |

#### Returns

`None`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="kind"></a> `kind` (static) | `'write_outside_transaction'` |  | [tx_options.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/tx_options.py) |

