[API](../README.md) / WriteInReadOnlyContextError

# Class: WriteInReadOnlyContextError

Defined in: [tx_options.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/tx_options.py)

The write=tx guard error: a write issued in a READ-ONLY scope. Mirrors v1
``WriteInReadOnlyContextError`` (the TS / rust / go analogue).

## Extends

- `Exception`

## Constructors

### constructor

```python
def __init__(self, operation: str, model: Optional[str]=None) -> None
```

Defined in: [tx_options.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/tx_options.py)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `operation` | `str` |  |
| `model?` | `Optional[str]` | **Default** `None` |

#### Returns

`None`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="kind"></a> `kind` (static) | `'write_in_read_only_context'` |  | [tx_options.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/tx_options.py) |

