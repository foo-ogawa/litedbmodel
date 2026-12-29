[API](../README.md) / withMiddlewareScope

# Function: withMiddlewareScope()

```php
function withMiddlewareScope(callable $fn, bool $inherit = true): mixed
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

Run `$fn` with an ISOLATED middleware registry pinned as the ambient scope (the PHP single-threaded
analogue of the TS `withMiddlewareScope` ALS run). The scope seeds a COPY of the currently-visible
registry (so app-wide registrations remain in effect), or, with `$inherit = false`, none of it but the logger; any
{@see registerMiddleware()} / per-scope state inside `$fn` mutates ONLY this scope, and the prior
ambient registry is restored on exit. Returns `$fn`'s value. It is also the request scope of the
connections ({@see ConnectionScope}): the connections its calls check out go back when it ends.

NB PHP is 1-request-1-process, so this is NOT concurrency isolation (there are no concurrent scopes
to keep apart — see the class doc). It is the "keep the global registry clean for THIS unit of work"
mechanism the tests use, and the honest single-threaded equivalent of the ALS scope.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `fn` | `callable` |  |
| `inherit?` | `bool` | **Default** `true` |

## Returns

`mixed`

