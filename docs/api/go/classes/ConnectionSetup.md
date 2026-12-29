[API](../README.md) / ConnectionSetup

# Struct: ConnectionSetup

Defined in: [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go)

ConnectionSetup is one connection's inputs to [BuildRoutingConfig]: its Name (default when ""), its
[ConnectionConfig], and a [PoolFactory] that BuildRoutingConfig CALLS with the resolved config to
construct the pool(s) — so sizing/keepAlive are applied at construction and the config is the sole
cap source. SeparateWriter=true asks the factory for a DISTINCT writer pool (replica split);
otherwise the factory's reader pool is reused as the writer (single-pool, Reader == Writer).
Mirrors the TS ConnectionSetup.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="name"></a> `Name` | `string` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="config"></a> `Config` | [`ConnectionConfig`](../classes/ConnectionConfig.md) |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="poolfactory"></a> `PoolFactory` | [`PoolFactory`](../README.md#poolfactory) |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="separatewriter"></a> `SeparateWriter` | `bool` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |

