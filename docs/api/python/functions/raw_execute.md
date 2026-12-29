[API](../README.md) / raw\_execute

# Function: raw\_execute()

```python
def raw_execute(ctx: ExecutionContext, sql: str, params: Sequence[Any]=(), write: bool=False, db: Optional[str]=None) -> RawResult
```

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

Raw ``execute(sql, params)`` THROUGH the seam (design §4 D3): a registered SQL-level middleware
intercepts it, connection routing resolves the connection, and an ambient transaction (if the ctx is
tx-scoped) applies — because it is the SAME ``execute``/``run`` seam the ORM uses, not a direct driver
call. A row-returning statement runs ``execute``; a non-returning one runs ``run`` (the WRITE seam). A
row-returning statement takes the write intent (writer routing / tx connection) unless it is certainly
read-only (:func:`_is_read_only_statement`: ``INSERT … RETURNING`` and ``SELECT … FOR UPDATE`` go to
the writer); ``write`` forces the write intent; ``db`` names the connection (``None`` ⇒ the default).
Mirrors the TS ``rawExecute``.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `ctx` | [`ExecutionContext`](../classes/ExecutionContext.md) |  |
| `sql` | `str` |  |
| `params?` | `Sequence[Any]` | **Default** `()` |
| `write?` | `bool` | **Default** `False` |
| `db?` | `Optional[str]` | **Default** `None` |

## Returns

[`RawResult`](../classes/RawResult.md)

