[API](../README.md) / RawResult

# Class: RawResult

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

The raw-statement result: a row list (for a row-returning statement) plus the affected-rows count
(mirrors v1 `ExecuteResult { rows, rowCount }` / the TS `RawResult`). A non-row statement resolves
`rows: []`.

## Constructors

### constructor

```php
public function __construct(array $rows, ?int $rowCount)
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

The rows of a raw statement and its affected-row count.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `rows` | `array` |
| `rowCount` | `?int` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="rows"></a> `rows` (readonly) | `array` |  | [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php) |
| <a id="rowcount"></a> `rowCount` (readonly) | `?int` |  | [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php) |

