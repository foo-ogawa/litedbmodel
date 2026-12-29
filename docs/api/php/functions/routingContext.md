[API](../README.md) / routingContext

# Function: routingContext()

```php
function routingContext(RoutingConfig $routing, ?MiddlewareChain $middleware = null): RoutingExecutionContext
```

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

Build a {@see RoutingExecutionContext} from a {@see RoutingConfig} (the routing-aware ctx a routed
deployment threads in place of {@see Context::forPdo()}). The default connection's WRITER pool's
backing driver is used for the base ctx's `driver()` (the non-routed tx accessor); routing resolves
the actual per-statement pool from the registry. Convenience over the ctor.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `routing` | [`RoutingConfig`](../classes/RoutingConfig.md) |  |
| `middleware?` | `?`[`MiddlewareChain`](../classes/MiddlewareChain.md) | **Default** `null` |

## Returns

`RoutingExecutionContext`

