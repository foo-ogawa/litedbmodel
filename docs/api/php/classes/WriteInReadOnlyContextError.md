[API](../README.md) / WriteInReadOnlyContextError

# Class: WriteInReadOnlyContextError

Defined in: [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php)

The write=tx guard error: a write issued in a READ-ONLY scope. Mirrors v1
`WriteInReadOnlyContextError` (the TS / rust / go / py analogue).

## Extends

- `RuntimeException`

## Constructors

### constructor

```php
public function __construct(string $operation, ?string $model = null)
```

Defined in: [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php)

A write `$operation` (on `$model`) issued in a read-only scope.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `operation` | `string` |  |
| `model?` | `?string` | **Default** `null` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="kind"></a> `KIND` (static readonly) | `'write_in_read_only_context'` |  | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |
| <a id="kind"></a> `kind` (readonly) | `string` |  | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |
| <a id="operation"></a> `operation` (readonly) | `string` |  | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |
| <a id="model"></a> `model` (readonly) | `?string` |  | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |

