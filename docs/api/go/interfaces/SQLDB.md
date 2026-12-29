[API](../README.md) / SQLDB

# Interface: SQLDB

Defined in: [sqldb.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/sqldb.go)

SQLDB is the minimal database/sql surface the runtime needs (a *sql.DB or *sql.Tx satisfies it).

## Methods

### Query()

```go
Query(query string, args ...any) (*sql.Rows, error)
```

Defined in: [sqldb.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/sqldb.go)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `query` | `string` |
| `...args` | `...any` |

#### Returns

`(*sql.Rows, error)`

***

### Exec()

```go
Exec(query string, args ...any) (sql.Result, error)
```

Defined in: [sqldb.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/sqldb.go)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `query` | `string` |
| `...args` | `...any` |

#### Returns

`(sql.Result, error)`

