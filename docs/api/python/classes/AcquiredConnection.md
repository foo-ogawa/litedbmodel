[API](../README.md) / AcquiredConnection

# Class: AcquiredConnection

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

The writer connection of a database, taken by the application for transactions (``TransactionOptions.connection``) so
that connections are taken in the order of the calls. The request scope keeps it.

## Constructors

### constructor

```python
def __init__(self, ctx: ExecutionContext, conn: Any) -> None
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | [`ExecutionContext`](../classes/ExecutionContext.md) |
| `conn` | `Any` |

#### Returns

`None`

## Methods

### release()

```python
def release(self, error: Optional[BaseException]=None) -> None
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

End the use of the connection, once, however often it is called: it stays with the request scope. With ``error``
it is dropped, and what follows in the scope runs on another one.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `error?` | `Optional[BaseException]` | **Default** `None` |

#### Returns

`None`

