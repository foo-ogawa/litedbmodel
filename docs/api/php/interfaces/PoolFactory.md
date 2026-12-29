[API](../README.md) / PoolFactory

# Interface: PoolFactory

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

A driver's pool factory: BUILD a {@see PdoPool} from a {@see ResolvedConnectionConfig}, returning the
pool + a closer. The PHP analogue of the TS {@see PoolFactory} shape `(config, role) -> { pool, close }`.

In PHP a factory constructs a `\PDO` from the config's connection params and applies the CONSTRUCTION
knobs that ARE meaningful here — `keepAlive` → {@see PDO::ATTR_PERSISTENT} (a warm persistent
connection), `connectTimeoutMillis` → {@see PDO::ATTR_TIMEOUT}. Pool sizing (`minPool`/`maxPool`),
`idleTimeoutMillis` and `keepAliveInitialDelayMillis` are N/A in PHP (no in-process pool / no per-probe TCP
keepalive delay in \PDO — see the file docblock) and are NOT read by
{@see PdoPoolFactory} — they are inert by construction, not by a silently-dropped knob.

`$role` ('reader'|'writer') lets a factory build a distinct replica connection for the reader vs. the
writer (a real reader/writer split would target different hosts via role-varied config); a factory
that returns the SAME pool for both roles collapses to single-pool (reader === writer).

## Methods

### build()

```php
public function build(ResolvedConnectionConfig $config, string $role): array
```

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

Build the pool of one role (`reader` or `writer`) from the resolved config, with its closer.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `config` | [`ResolvedConnectionConfig`](../classes/ResolvedConnectionConfig.md) |
| `role` | `string` |

#### Returns

`array`

