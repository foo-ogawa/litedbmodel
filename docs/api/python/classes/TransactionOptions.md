[API](../README.md) / TransactionOptions

# Class: TransactionOptions

Defined in: [tx_options.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/tx_options.py)

Options for a transaction (the Phase B contract; mirrors v1 ``TransactionOptions`` plus the new
``isolation``, and the TS/rust/go ``TransactionOptions``). Every field is optional with a stable
default; the field names + defaults match the other ports EXACTLY (retry_on_error=True,
retry_limit=3, retry_duration=200 ms, rollback_only=False, isolation=None). NB this DIFFERS from
the v1 defaults (retry OFF, 100 ms) — the v2 Phase B contract (``tx-options.ts``) is the SSoT the
5 ports mirror, and it defaults retry ON with a 200 ms base.

## Constructors

### constructor

```python
def __init__(self, isolation: Optional[IsolationLevel]=None, retry_on_error: bool=True, retry_limit: int=3, retry_duration: int=200, rollback_only: bool=False, connection: Optional[Any]=None) -> None
```

Defined in: [tx_options.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/tx_options.py)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `isolation?` | `Optional[`[`IsolationLevel`](../README.md#isolationlevel)`]` | **Default** `None` |
| `retry_on_error?` | `bool` | **Default** `True` |
| `retry_limit?` | `int` | **Default** `3` |
| `retry_duration?` | `int` | **Default** `200` |
| `rollback_only?` | `bool` | **Default** `False` |
| `connection?` | `Optional[Any]` | **Default** `None` |

#### Returns

`None`

