[API](../README.md) / BuildRoutingConfig

# Function: BuildRoutingConfig()

```go
func BuildRoutingConfig(setups []ConnectionSetup) (BuiltRouting, error)
```

Defined in: [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go)

BuildRoutingConfig is the C3 SetConfig: build the [RoutingConfig] a routed [ExecutionContext] runs
on, plus a Close() that shuts every constructed pool. Build it from one or more [ConnectionSetup]s
(the one named "default", or the first unnamed, is the default connection). Mirrors the TS
buildRoutingConfig.

For each setup: resolve the config, CALL its [PoolFactory] to construct the pool(s) — so
MaxPool/IdleTimeoutMillis/KeepAlive/KeepAliveInitialDelayMillis/ConnectTimeoutMillis are applied at
construction (the config is the SOLE source of the cap). The connection values (statement timeout,
search_path, charset) travel in the connection startup, built from each pool's own config.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `setups` | `[]`[`ConnectionSetup`](../classes/ConnectionSetup.md) |

## Returns

`(`[`BuiltRouting`](../classes/BuiltRouting.md)`, error)`

