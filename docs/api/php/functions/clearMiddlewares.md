[API](../README.md) / clearMiddlewares

# Function: clearMiddlewares()

```php
function clearMiddlewares(): void
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

Take off every middleware registered outside a scope. A scope that is open keeps the ones it started with until it ends.
One middleware is taken off by the closure {@see use_()} returned.

## Returns

`void`

