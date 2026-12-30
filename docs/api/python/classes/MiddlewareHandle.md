[API](../README.md) / MiddlewareHandle

# Class: MiddlewareHandle

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

The registration handle returned by :func:`create_middleware`. :func:`use` / :func:`register_middleware`
bind its ``descriptor`` to the ambient/scope-local registry, and :meth:`state` reads the CURRENT
execution scope's state instance (v1 ``getCurrentContext()`` — a fresh per-scope copy of the config's
``state``, contextvars-isolated). ``descriptor`` is the underlying :class:`MiddlewareDescriptor`.

## Constructors

### constructor

```python
def __init__(self, descriptor: MiddlewareDescriptor, token: object, fresh: Callable[[], Any]) -> None
```

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `descriptor` | [`MiddlewareDescriptor`](../classes/MiddlewareDescriptor.md) |
| `token` | `object` |
| `fresh` | `Callable[[], Any]` |

#### Returns

`None`

## Methods

### state()

```python
def state(self) -> Any
```

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

The CURRENT execution scope's state instance (fresh per scope, v1 ``getCurrentContext()``).

#### Returns

`Any`

***

### reset\_state()

```python
def reset_state(self) -> None
```

Defined in: [middleware.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/middleware.py)

Reset the current scope's state to a fresh copy of the initial state (testing convenience).

#### Returns

`None`

