[API](../README.md) / ConnectionSetup

# Class: ConnectionSetup

Defined in: [connection_routing.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/connection_routing.py)

One connection's inputs to :func:`build_routing_config`: its NAME (default when absent), its
:class:`ConnectionConfig` (connection params + sizing + keepalive + session knobs), and a
:data:`PoolFactory` that :func:`build_routing_config` CALLS with the resolved config to construct
the pool(s) — so sizing/keepalive are applied at construction and the config is the sole cap source.

``separate_writer=True`` asks the factory for a DISTINCT writer pool (reader/writer replica split);
otherwise the factory's reader pool is reused as the writer (single-pool, reader IS writer). Mirrors
the TS ``ConnectionSetup``.

## Constructors

### constructor

```python
def __init__(self, pool_factory: PoolFactory, name: Optional[str]=None, config: Optional[ConnectionConfig]=None, separate_writer: bool=False) -> None
```

Defined in: [connection_routing.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/connection_routing.py)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `pool_factory` | `PoolFactory` |  |
| `name?` | `Optional[str]` | **Default** `None` |
| `config?` | `Optional[`[`ConnectionConfig`](../classes/ConnectionConfig.md)`]` | **Default** `None` |
| `separate_writer?` | `bool` | **Default** `False` |

#### Returns

`None`

