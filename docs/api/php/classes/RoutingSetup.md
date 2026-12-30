[API](../README.md) / RoutingSetup

# Class: RoutingSetup

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

The C3 `setConfig` result: the {@see RoutingConfig} a {@see RoutingExecutionContext} runs on, plus a
`close()` that shuts every constructed pool (closeAllPools). Mirrors the TS `buildRoutingConfig`
result `{ routing, close }`.

## Constructors

### constructor

```php
public function __construct(RoutingConfig $routing, PoolCloser $close)
```

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

The routing config to run on, and the closer of the pools it was built with.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `routing` | [`RoutingConfig`](../classes/RoutingConfig.md) |
| `close` | [`PoolCloser`](../classes/PoolCloser.md) |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="routing"></a> `routing` (readonly) | [`RoutingConfig`](../classes/RoutingConfig.md) |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="close"></a> `close` (readonly) | [`PoolCloser`](../classes/PoolCloser.md) |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |

## Methods

### closeAllPools()

```php
public function closeAllPools(): void
```

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

Close every constructed pool (the closeAllPools surface).

#### Returns

`void`

