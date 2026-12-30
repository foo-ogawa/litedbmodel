[API](../README.md) / TransactionClosedError

# Class: TransactionClosedError

Defined in: [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php)

A statement issued on the context of a transaction that has ended: it would run outside any transaction.

## Extends

- `RuntimeException`

## Constructors

### constructor

```php
public function __construct()
```

Defined in: [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php)

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="kind"></a> `KIND` (static readonly) | `'transaction_closed'` |  | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |
| <a id="kind"></a> `kind` (readonly) | `string` |  | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |

