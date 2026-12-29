[API](../README.md) / RoutingConfig

# Class: RoutingConfig

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

The routing configuration a {@see RoutingExecutionContext} carries to complete its
`connectionFor(intent)` resolution (steps 2-4): the multi-DB {@see ConnectionRegistry}. Mirrors the TS {@see RoutingConfig}.

## Constructors

### constructor

```php
public function __construct(ConnectionRegistry $registry)
```

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

The connections statements are routed to.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `registry` | `ConnectionRegistry` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="registry"></a> `registry` (readonly) | `ConnectionRegistry` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |

