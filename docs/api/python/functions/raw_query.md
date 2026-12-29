[API](../README.md) / raw\_query

# Function: raw\_query()

```python
def raw_query(ctx: ExecutionContext, sql: str, params: Sequence[Any]=()) -> Rows
```

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

:func:`raw_execute` for a statement whose rows are all it returns, run inside the ``query`` method
hooks (``model`` is ``None``), which may pass another ``sql`` / ``params`` on.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `ctx` | [`ExecutionContext`](../classes/ExecutionContext.md) |  |
| `sql` | `str` |  |
| `params?` | `Sequence[Any]` | **Default** `()` |

## Returns

`Rows`

