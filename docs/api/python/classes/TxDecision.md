[API](../README.md) / TxDecision

# Class: TxDecision

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

The body's decision about how to end the transaction — so a body can legitimately ROLLBACK and
STILL return a value (the gate short-circuit: a failed gate rolls back but is NOT an error, it
returns ``committed:false``). A raised exception from the body always rolls back + re-raises.

## Constructors

### constructor

```python
def __init__(self, rollback: bool, value: Any) -> None
```

Defined in: [exec_context.py](https://github.com/foo-ogawa/litedbmodel/blob/main/python/litedbmodel_runtime/exec_context.py)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `rollback` | `bool` |
| `value` | `Any` |

#### Returns

`None`

