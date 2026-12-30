[API](../README.md) / MiddlewareDescriptor

# Class: MiddlewareDescriptor

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

A registered middleware: its (optional) SQL-level hook, its method hook of each key, and a per-scope
STATE factory + token. {@see registerMiddleware()} registers ONE of these. Built by
{@see createMiddleware()} from the ergonomic (v1-shaped) config; a hand-built descriptor is also
accepted. Mirrors the TS `MiddlewareDescriptor`.

## Constructors

### constructor

```php
public function __construct($sql = null, array $methods = [], ?object $stateToken = null, $freshState = null)
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

One middleware: its SQL-level hook and how its per-scope state is made.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql?` | `mixed` | the SQL-level `execute` hook **Default** `null` |
| `methods?` | `array` | the method hook of each key, called `($model, $next, ...$args)`. **Default** `[]` |
| `stateToken?` | `?object` | the identity key for this middleware's per-scope state instance **Default** `null` |
| `freshState?` | `mixed` | builds a FRESH state object (a deep copy of the **Default** `null` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="sql"></a> `sql` | `mixed` |  | [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php) |
| <a id="methods"></a> `methods` | `array` |  | [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php) |
| <a id="statetoken"></a> `stateToken` (readonly) | `?object` |  | [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php) |
| <a id="freshstate"></a> `freshState` | `mixed` |  | [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php) |

