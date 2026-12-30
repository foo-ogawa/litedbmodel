[API](../README.md) / WriteOutsideTransactionError

# Class: WriteOutsideTransactionError

Defined in: [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php)

The write=tx guard error: a write issued OUTSIDE a {@see transaction()} boundary. Mirrors v1
`WriteOutsideTransactionError` (the TS / rust / go / py analogue). Carries a stable `kind` so the
runtime surfaces it uniformly.

## Extends

- `RuntimeException`

## Constructors

### constructor

```php
public function __construct(string $operation, ?string $model = null, bool $ended = false)
```

Defined in: [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php)

A write `$operation` (on `$model`) issued outside a transaction. `$ended`: the transaction function ended its
transaction with a COMMIT or a ROLLBACK of its own.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `operation` | `string` |  |
| `model?` | `?string` | **Default** `null` |
| `ended?` | `bool` | **Default** `false` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="kind"></a> `KIND` (static readonly) | `'write_outside_transaction'` |  | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |
| <a id="kind"></a> `kind` (readonly) | `string` |  | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |
| <a id="operation"></a> `operation` (readonly) | `string` |  | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |
| <a id="model"></a> `model` (readonly) | `?string` |  | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |

