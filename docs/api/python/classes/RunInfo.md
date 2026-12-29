[API](../README.md) / RunInfo

# Class: RunInfo

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

The summary of a non-returning write: affected-row count + last insert rowid.

## Constructors

### constructor

```python
def __init__(self, changes: int, last_insert_rowid: int) -> None
```

Defined in: [driver.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/driver.py)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `changes` | `int` |
| `last_insert_rowid` | `int` |

#### Returns

`None`

