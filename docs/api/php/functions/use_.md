[API](../README.md) / use\_

# Function: use\_()

```php
function use_(MiddlewareHandle|MiddlewareDescriptor $mw, ?Registry $registry = null): callable
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

The v1-`DBModel.use`-named alias of {@see registerMiddleware()} (`use` is a PHP keyword, hence the
trailing underscore). Register a middleware; returns an un-register closure.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `mw` | [`MiddlewareHandle`](../classes/MiddlewareHandle.md)`\|`[`MiddlewareDescriptor`](../classes/MiddlewareDescriptor.md) |  |
| `registry?` | `?Registry` | **Default** `null` |

## Returns

`callable`

