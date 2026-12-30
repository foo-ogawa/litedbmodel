[API](../README.md) / ConnectionSetup

# Class: ConnectionSetup

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

One connection's inputs to {@see setConfig()}: its NAME (default when absent), its
{@see ConnectionConfig}, and a {@see PoolFactory} that {@see setConfig()} CALLS with the resolved
config to construct the pool(s). Mirrors the TS {@see ConnectionSetup}.

`$separateWriter = true` asks the factory for a DISTINCT writer pool (reader/writer replica split);
otherwise the factory's reader pool is reused as the writer (single-pool, reader === writer).

## Constructors

### constructor

```php
public function __construct(PoolFactory $poolFactory, ?ConnectionConfig $config = null, ?string $name = null, bool $separateWriter = false)
```

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

One connection: its pool factory, settings (null: the defaults), name (null: the default one), and whether the writer gets a pool of its own.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `poolFactory` | [`PoolFactory`](../interfaces/PoolFactory.md) |  |
| `config?` | `?`[`ConnectionConfig`](../classes/ConnectionConfig.md) | **Default** `null` |
| `name?` | `?string` | **Default** `null` |
| `separateWriter?` | `bool` | **Default** `false` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="poolfactory"></a> `poolFactory` (readonly) | [`PoolFactory`](../interfaces/PoolFactory.md) |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="config"></a> `config` (readonly) | `?`[`ConnectionConfig`](../classes/ConnectionConfig.md) |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="name"></a> `name` (readonly) | `?string` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="separatewriter"></a> `separateWriter` (readonly) | `bool` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |

