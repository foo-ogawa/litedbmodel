[API](../README.md) / registerMiddleware

# Function: registerMiddleware()

```php
function registerMiddleware(MiddlewareHandle|MiddlewareDescriptor $mw, ?Registry $registry = null): callable
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

**Native `registerMiddleware`** (design §4 "native 側でも登録可"): register a {@see MiddlewareHandle}
(or a raw {@see MiddlewareDescriptor}) on the CURRENT scope's registry (the ambient per-scope one
inside {@see withMiddlewareScope()}, else the process-global default), OR on an EXPLICIT `$registry`.
Returns an un-register closure (v1 `DBModel.use` :414). This is the PHP runtime's own registration
API appending to its ctx chain — the shared CHAIN CONTRACT + ORDER, the language's closure body.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `mw` | [`MiddlewareHandle`](../classes/MiddlewareHandle.md)`\|`[`MiddlewareDescriptor`](../classes/MiddlewareDescriptor.md) |  |
| `registry?` | `?Registry` | **Default** `null` |

## Returns

`callable`

