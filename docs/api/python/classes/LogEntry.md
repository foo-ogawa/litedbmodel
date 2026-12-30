[API](../README.md) / LogEntry

# Class: LogEntry

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

One logged statement: the SQL, its params, and the wall-clock ms ``next`` took (v1 Logger
parity).

## Constructors

### constructor

```python
def __init__(self, sql: str, params: Sequence[Any], duration_ms: float) -> None
```

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `str` |
| `params` | `Sequence[Any]` |
| `duration_ms` | `float` |

#### Returns

`None`

