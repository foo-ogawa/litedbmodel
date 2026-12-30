[API](../README.md) / TxDecision

# Class: TxDecision

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

The body's decision about how to end the transaction — so a body can legitimately ROLLBACK and
STILL return a value (the gate short-circuit: a failed gate rolls back but is NOT an error, it
returns `committed:false`). A thrown exception from the body always rolls back + re-raises.

## Constructors

### constructor

```php
public function __construct(bool $rollback, $value)
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `rollback` | `bool` |
| `value` | `mixed` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="rollback"></a> `rollback` (readonly) | `bool` |  | [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php) |
| <a id="value"></a> `value` (readonly) | `mixed` |  | [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php) |

