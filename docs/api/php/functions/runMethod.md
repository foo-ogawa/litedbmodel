[API](../README.md) / runMethod

# Function: runMethod()

```php
function runMethod(string $key, $model, callable $core, array $args, ?Registry $registry = null): mixed
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

Run `$core(...$args)` inside the method hooks of `$key` of the current (or explicit `$registry`) scope, the
first registered outermost: each is called `($model, $next, ...$args)`, and `$next(...$args)` runs the rest
of the chain and then `$core`.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `key` | `string` |  |
| `model` | `mixed` |  |
| `core` | `callable` |  |
| `args` | `array` |  |
| `registry?` | `?Registry` | **Default** `null` |

## Returns

`mixed`

