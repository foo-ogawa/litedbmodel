[API](../README.md) / createMiddleware

# Function: createMiddleware()

```php
function createMiddleware(array $config): MiddlewareHandle
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

Build a {@see MiddlewareHandle} from a v1-shaped config (v1 `createMiddleware` parity). Each hook
body runs with `$this` bound (via {@see \Closure::bindTo()}) to the CURRENT scope's state object (a
fresh deep copy of `$config['state']` per scope, v1 `structuredClone` — v1 `getCurrentContext()`).
The `execute` hook is adapted from the v1 `(next, sql, params)` order to the seam's `(sql, params,
next)` order, so a v1 hook body ports unchanged. Each method hook is `($model, callable $next, mixed
...$args)` with `$this` bound the same way.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `config` | `array` |

## Returns

[`MiddlewareHandle`](../classes/MiddlewareHandle.md)

