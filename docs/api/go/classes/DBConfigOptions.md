[API](../README.md) / DBConfigOptions

# Struct: DBConfigOptions

Defined in: [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go)

DBConfigOptions are the options of [DBModel.SetConfig] and [DBModel.CreateDBBase]. A nil pointer takes
the default.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="connection"></a> `Connection` | `string` | Connection is the name of the database [DBModel.CreateDBBase] registers: the name a model's `connection` carries. SetConfig configures the default database and takes no name. | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |
| <a id="writerconfig"></a> `WriterConfig` | `*`[`DBConfig`](../classes/DBConfig.md) | WriterConfig is the writer database of a reader/writer separation; DBConfig is then the reader. A field WriterConfig leaves at its zero value is DBConfig's. | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |
| <a id="logger"></a> `Logger` | [`LogReceiver`](../interfaces/LogReceiver.md) | Logger receives the library's log messages: each SQL statement and its outcome (Debug), a failed statement (Error). A *slog.Logger can be passed as it is. It is process-wide, set by SetConfig. | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |

