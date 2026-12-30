[API](../README.md) / RawResult

# Class: RawResult

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

The raw-statement result: a row list (for a row-returning statement) plus the affected-rows count
(mirrors v1 ``ExecuteResult {rows, rowCount}``). A non-row statement resolves ``rows=[]``.

## Constructors

### constructor

```python
def __init__(self, rows: Rows, row_count: Optional[int]) -> None
```

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `rows` | `Rows` |
| `row_count` | `Optional[int]` |

#### Returns

`None`

