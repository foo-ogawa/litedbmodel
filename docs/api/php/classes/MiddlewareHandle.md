[API](../README.md) / MiddlewareHandle

# Class: MiddlewareHandle

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

The registration handle returned by {@see createMiddleware()}: {@see descriptor()} is the underlying
{@see MiddlewareDescriptor} (for {@see registerMiddleware()} / {@see use_()}); {@see state()} reads
the CURRENT scope's state instance (fresh per scope, v1 `getCurrentContext()`); {@see resetState()}
resets it. Mirrors the TS `MiddlewareHandle`.

## Constructors

### constructor

```php
public function __construct(MiddlewareDescriptor $descriptor, $stateReader = null, $stateReset = null)
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

The handle of one middleware: its descriptor and the access to its state.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `descriptor` | [`MiddlewareDescriptor`](../classes/MiddlewareDescriptor.md) |  |
| `stateReader?` | `mixed` | reads the state for a registry (null ⇒ default scope). **Default** `null` |
| `stateReset?` | `mixed` | resets the state for a registry. **Default** `null` |

## Methods

### descriptor()

```php
public function descriptor(): MiddlewareDescriptor
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

The underlying descriptor (register via {@see registerMiddleware()} / {@see use_()}).

#### Returns

[`MiddlewareDescriptor`](../classes/MiddlewareDescriptor.md)

***

### state()

```php
public function state(?Registry $registry = null): object
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

The CURRENT scope's state instance for this middleware (fresh per scope, v1 `getCurrentContext()`).
Pass an explicit `$registry` to read THAT registry's copy (the explicit-registry-scope form).

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `registry?` | `?Registry` | **Default** `null` |

#### Returns

`object`

***

### resetState()

```php
public function resetState(?Registry $registry = null): void
```

Defined in: [Middleware.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/Middleware.php)

Reset this middleware's state in the current (or explicit `$registry`) scope to a fresh copy.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `registry?` | `?Registry` | **Default** `null` |

#### Returns

`void`

