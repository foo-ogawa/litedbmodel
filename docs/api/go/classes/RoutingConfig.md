[API](../README.md) / RoutingConfig

# Struct: RoutingConfig

Defined in: [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go)

RoutingConfig is the routing configuration a routed [ExecutionContext] carries to complete its
connectionFor resolution (steps 2-4): the multi-DB [connectionRegistry]. Absent ⇒ the ctx falls back
to its single primary-db connection (the byte-identical Phase A/B path). Mirrors the TS RoutingConfig.

