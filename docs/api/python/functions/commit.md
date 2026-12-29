[API](../README.md) / commit

# Function: commit()

```python
def commit(value: _T) -> TxDecision
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

The COMMIT decision (the tx's owned connection commits, then ``value`` returns).

## Parameters

| Parameter | Type |
| ------ | ------ |
| `value` | `_T` |

## Returns

[`TxDecision`](../classes/TxDecision.md)

