[API](../README.md) / LogEntry

# Class: LogEntry

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

One logged statement: the SQL, its params, and the wall-clock ms `next` took (v1 Logger parity).

## Constructors

### constructor

```php
public function __construct(string $sql, array $params, float $durationMs)
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

One logged statement.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `string` |  |
| `params` | `array` |  |
| `durationMs` | `float` | wall-clock milliseconds the wrapped `next` (chain remainder + execute) took. |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="sql"></a> `sql` (readonly) | `string` |  | [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php) |
| <a id="params"></a> `params` (readonly) | `array` |  | [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php) |
| <a id="durationms"></a> `durationMs` (readonly) | `float` |  | [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php) |

