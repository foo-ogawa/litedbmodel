[API](../README.md) / RoutingConfig

# Class: RoutingConfig

Defined in: [connection_routing.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/connection_routing.py)

The routing configuration an :class:`ExecutionContext` carries to complete its
``connection_for(intent)`` resolution (steps 2-4): the multi-DB :class:`ConnectionRegistry`. Absent ⇒
the ctx falls back to its single default driver — the byte-identical Phase A/B path. Mirrors the TS
``RoutingConfig``.

## Constructors

### constructor

```python
def __init__(self, registry: ConnectionRegistry) -> None
```

Defined in: [connection_routing.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/connection_routing.py)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `registry` | `ConnectionRegistry` |

#### Returns

`None`

