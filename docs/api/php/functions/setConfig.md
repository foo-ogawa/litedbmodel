[API](../README.md) / setConfig

# Function: setConfig()

```php
function setConfig(array $setups): RoutingSetup
```

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

The C3 `setConfig` — {@see buildRoutingConfig()}'s PHP name. Build a {@see RoutingConfig} from one or
more {@see ConnectionSetup}s (the one named `default`, or the first unnamed, is the default
connection). For each setup: resolve the config, CALL its {@see PoolFactory} to construct the
pool(s) — so `keepAlive` and the session knobs (queryTimeout/searchPath/charset) are applied at
construction. Mirrors the TS `buildRoutingConfig`.

(PHP honesty: pool SIZING `minPool`/`maxPool` is N/A here — see the file docblock — so unlike the TS
reference there is no "sizing is the sole cap" step. `keepAlive` is the meaningful construction knob.)

## Parameters

| Parameter | Type |
| ------ | ------ |
| `setups` | `array` |

## Returns

[`RoutingSetup`](../classes/RoutingSetup.md)

