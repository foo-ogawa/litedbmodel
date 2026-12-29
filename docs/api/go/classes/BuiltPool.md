[API](../README.md) / BuiltPool

# Struct: BuiltPool

Defined in: [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go)

BuiltPool is a [PoolFactory]'s output: the [connPool] seam adapter + a [PoolCloser].

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="pool"></a> `Pool` | `connPool` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="close"></a> `Close` | [`PoolCloser`](../README.md#poolcloser) |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |

