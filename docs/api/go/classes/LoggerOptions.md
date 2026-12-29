[API](../README.md) / LoggerOptions

# Struct: LoggerOptions

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

LoggerOptions configures [Logger]: a sink called with each entry, and an injectable clock (tests).

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="sink"></a> `Sink` | `func(`[`LogEntry`](../classes/LogEntry.md)`)` | Sink is called with each [LogEntry] as its statement completes (after `next`). nil ⇒ record only. | [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go) |
| <a id="now"></a> `Now` | `func() time.Time` | Now is an injectable clock (tests). nil ⇒ time.Now. | [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go) |

