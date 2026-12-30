[API](../README.md) / Logger

# Function: Logger()

```php
function Logger(?callable $sink = null, ?callable $now = null): MiddlewareHandle
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

The standard **Logger middleware** (design §4): a
SQL-level hook that records the SQL, its params, and the wall-clock ms each statement takes. Every
statement through the seam — read, write, tx-control, relation-batch — is logged (it is an
`execute`-level hook). Register it with {@see registerMiddleware()}. Timing brackets the `$next`
call, so it measures the connection execute (chain remainder included), NOT just the record call.

The per-scope log history lives on the handle's `state()->entries` (v1
`getCurrentContext()->getLogs()`) — a scope-local list; outside a scope no entry is kept. `$sink` is
called with each entry as its statement completes; `$now` is an injectable clock (tests). Mirrors the TS `Logger`.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sink?` | `?callable` | called with each {@see LogEntry} after `next`. **Default** `null` |
| `now?` | `?callable` | injectable millisecond clock (default: `microtime(true)*1000`). **Default** `null` |

## Returns

[`MiddlewareHandle`](../classes/MiddlewareHandle.md)

