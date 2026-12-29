[API](../README.md) / LogReceiver

# Interface: LogReceiver

Defined in: [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go)

LogReceiver receives the library's log messages; pass one as [DBConfigOptions].Logger. A *slog.Logger
satisfies it as it is.

## Methods

### Debug()

```go
Debug(msg string, args ...any)
```

Defined in: [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `msg` | `string` |
| `...args` | `...any` |

***

### Info()

```go
Info(msg string, args ...any)
```

Defined in: [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `msg` | `string` |
| `...args` | `...any` |

***

### Warn()

```go
Warn(msg string, args ...any)
```

Defined in: [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `msg` | `string` |
| `...args` | `...any` |

***

### Error()

```go
Error(msg string, args ...any)
```

Defined in: [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `msg` | `string` |
| `...args` | `...any` |

