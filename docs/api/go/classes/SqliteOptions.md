[API](../README.md) / SqliteOptions

# Struct: SqliteOptions

Defined in: [sqlite_open.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/sqlite_open.go)

SqliteOptions are the per-connection PRAGMAs and the pool ceiling [OpenSqlite] applies. A zero value
selects the default of each field.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="journalmode"></a> `JournalMode` | `string` | JournalMode is `PRAGMA journal_mode`: DELETE, TRUNCATE, PERSIST, MEMORY, WAL or OFF (case-insensitive). "" ⇒ WAL. | [sqlite_open.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/sqlite_open.go) |
| <a id="synchronous"></a> `Synchronous` | `string` | Synchronous is `PRAGMA synchronous`: OFF, NORMAL, FULL or EXTRA (case-insensitive). "" ⇒ FULL. | [sqlite_open.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/sqlite_open.go) |
| <a id="busytimeoutmillis"></a> `BusyTimeoutMillis` | `int` | BusyTimeoutMillis is `PRAGMA busy_timeout` (milliseconds a locked database is retried). 0 ⇒ 5000. | [sqlite_open.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/sqlite_open.go) |
| <a id="foreignkeys"></a> `ForeignKeys` | `*bool` | ForeignKeys is `PRAGMA foreign_keys`. nil ⇒ ON. | [sqlite_open.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/sqlite_open.go) |
| <a id="maxopenconns"></a> `MaxOpenConns` | `int` | MaxOpenConns is the *sql.DB pool ceiling. 0 ⇒ [defaultPoolSize]. | [sqlite_open.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/sqlite_open.go) |

