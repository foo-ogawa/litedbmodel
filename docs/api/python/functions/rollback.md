[API](../README.md) / rollback

# Function: rollback()

```python
def rollback(value: _T) -> TxDecision
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

The (non-error) ROLLBACK decision (the tx's owned connection rolls back, then ``value`` returns
— a legitimate gate short-circuit).

## Parameters

| Parameter | Type |
| ------ | ------ |
| `value` | `_T` |

## Returns

[`TxDecision`](../classes/TxDecision.md)

