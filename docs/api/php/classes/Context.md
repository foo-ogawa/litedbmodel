[API](../README.md) / Context

# Class: Context

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

Backward-compat factory (§6) + the raw-`\PDO`-or-ctx coercion the public entry points accept, so
every existing caller (conformance / livedb / bench / unit) that threads a raw `\PDO` keeps working
byte-identically while the ctx-threaded internals funnel every SQL through the seam.

## Methods

### ambientChain()

```php
public static function ambientChain(): MiddlewareChain
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

The shared ambient-sourced middleware chain (Phase D — resolves the registry at wrap time).

#### Returns

[`MiddlewareChain`](../classes/MiddlewareChain.md)

***

### forPdo()

```php
public static function forPdo(PDO $pdo): ExecutionContext
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

**Backward-compat wrapper (§6).** Wrap a raw `\PDO` in a thin {@see ExecutionContext}: reader =
writer = the same PDO, the AMBIENT-sourced middleware chain (Phase D — empty ⇒ byte-identical
passthrough), a single DB, no pinned tx connection. Existing callers keep working
**byte-identically** when no middleware is registered — the seam is a pure passthrough to
`$pdo->prepare(...)->execute()`; a registered SQL-level middleware ({@see registerMiddleware()})
intercepts every statement. The PHP analogue of the TS `contextForDriver` / rust `for_driver` /
go `ContextForDB` / python `context_for_driver`.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `pdo` | `PDO` |

#### Returns

[`ExecutionContext`](../classes/ExecutionContext.md)

***

### of()

```php
public static function of(PDO|ExecutionContext $pdoOrCtx): ExecutionContext
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

Accept EITHER a raw `\PDO` (wrap it via {@see forPdo()} — the byte-identical backward-compat
path) OR an already-built {@see ExecutionContext} (pass through). The leaf transport binding
({@see Leaves::withTransport()}) takes this
union so every existing raw-`\PDO` caller keeps working while the internals thread a ctx.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `pdoOrCtx` | `PDO\|`[`ExecutionContext`](../classes/ExecutionContext.md) |

#### Returns

[`ExecutionContext`](../classes/ExecutionContext.md)

