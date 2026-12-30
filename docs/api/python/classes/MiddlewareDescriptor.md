[API](../README.md) / MiddlewareDescriptor

# Class: MiddlewareDescriptor

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

A registered middleware: its (optional) SQL-level :data:`SqlHook` and its :data:`MethodHook` of each
key. :func:`use` registers ONE of these. Built by :func:`create_middleware` from the ergonomic
(v1-shaped) config; a hand-built descriptor is also accepted.

## Constructors

### constructor

```python
def __init__(self, sql: Optional[SqlHook]=None, methods: Optional[Mapping[str, MethodHook]]=None) -> None
```

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql?` | `Optional[SqlHook]` | **Default** `None` |
| `methods?` | `Optional[Mapping[str, MethodHook]]` | **Default** `None` |

#### Returns

`None`

