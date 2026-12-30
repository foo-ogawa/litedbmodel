[API](../README.md) / BuiltRouting

# Struct: BuiltRouting

Defined in: [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go)

BuiltRouting is the C3 SetConfig result: the [RoutingConfig] a routed [ExecutionContext] runs on,
plus a Close() that shuts every constructed pool ([CloseAllPools]). Mirrors the TS
buildRoutingConfig return.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="routing"></a> `Routing` | [`RoutingConfig`](../classes/RoutingConfig.md) |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="close"></a> `Close` | [`PoolCloser`](../README.md#poolcloser) |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |

