[API](../README.md) / LoggerState

# Struct: LoggerState

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

LoggerState is the Logger's per-scope log history (the handle's State) — concurrent scopes each
collect their OWN entries (isolated). Guarded so a middleware firing across goroutines within one
scope does not race the slice append.

## Methods

### Entries()

```go
func (s *LoggerState) Entries() []LogEntry
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

Entries returns a copy of the recorded entries (in statement order).

#### Returns

`[]`[`LogEntry`](../classes/LogEntry.md)

