[API](../README.md) / TransactionRolledBackError

# Class: TransactionRolledBackError

Defined in: [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php)

The database rolled the transaction back when a statement in it failed, and the body went on: thrown for the next
statement (MySQL, SQLite), or in place of the body's value. `getPrevious()` is the failure of that statement; when
that one is retryable (a deadlock), {@see transaction()} runs the body again as it does for the failure itself.

## Extends

- `RuntimeException`

## Constructors

### constructor

```php
public function __construct(Throwable $failure, bool $savepoint = false)
```

Defined in: [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php)

`$failure` is the failure of the statement after which the transaction was rolled back.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `failure` | `Throwable` |  |
| `savepoint?` | `bool` | a savepoint would have kept the transaction (PostgreSQL) **Default** `false` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="kind"></a> `KIND` (static readonly) | `'transaction_rolled_back'` |  | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |
| <a id="kind"></a> `kind` (readonly) | `string` |  | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |

