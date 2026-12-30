[API](../README.md) / close\_all\_pools

# Function: close\_all\_pools()

```python
def close_all_pools(closers: Optional[Sequence[PoolCloser]]=None) -> None
```

Defined in: [connection_routing.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/connection_routing.py)

Close every DISTINCT pool closer (deduped by identity), then raise the first failure (if any). Mirrors
the TS ``closeRouting``.

Without ``closers``: close the pools of every database of ``DBModel.set_config`` and
``DBModel.create_db_base`` and forget the configuration — a statement after it fails as before
``set_config``, until ``set_config`` or ``create_db_base`` configures a database again. A connection a
request scope still holds is closed when the scope returns it.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `closers?` | `Optional[Sequence[PoolCloser]]` | **Default** `None` |

## Returns

`None`

