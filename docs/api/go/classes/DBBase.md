[API](../README.md) / DBBase

# Struct: DBBase

Defined in: [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go)

DBBase is a database registered under a name with [DBModel.CreateDBBase]: the one the models whose
`connection` carries that name use.

## Methods

### AcquireConnection()

```go
func (b *DBBase) AcquireConnection(ctx context.Context) (*AcquiredConnection, error)
```

Defined in: [acquired_connection.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/acquired_connection.go)

AcquireConnection is [DBModel.AcquireConnection] for this database.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `context.Context` |

#### Returns

`(*`[`AcquiredConnection`](../classes/AcquiredConnection.md)`, error)`

***

### Execute()

```go
func (b *DBBase) Execute(ctx context.Context, sql string, params []any) (RawResult, error)
```

Defined in: [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go)

Execute is [DBModel.Execute] on this database.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `context.Context` |
| `sql` | `string` |
| `params` | `[]any` |

#### Returns

`(`[`RawResult`](../classes/RawResult.md)`, error)`

***

### InTransaction()

```go
func (b *DBBase) InTransaction(ctx context.Context) bool
```

Defined in: [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go)

InTransaction is [DBModel.InTransaction] of this database.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `context.Context` |

#### Returns

`bool`

***

### Pool()

```go
func (b *DBBase) Pool(ctx context.Context) (*sql.DB, error)
```

Defined in: [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go)

Pool is [DBModel.Pool] of this database.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `context.Context` |

#### Returns

`(*sql.DB, error)`

***

### Query()

```go
func (b *DBBase) Query(ctx context.Context, sql string, params []any) ([]map[string]any, error)
```

Defined in: [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go)

Query is [DBModel.Query] on this database.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `context.Context` |
| `sql` | `string` |
| `params` | `[]any` |

#### Returns

`([]map[string]any, error)`

***

### Transaction()

```go
func (b *DBBase) Transaction(ctx context.Context, fn func(txCtx context.Context) error, options ...TransactionOptions) error
```

Defined in: [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go)

Transaction is [DBModel.Transaction] on this database.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `context.Context` |
| `fn` | `func(txCtx context.Context) error` |
| `...options` | `...TransactionOptions` |

#### Returns

`error`

***

### WithWriter()

```go
func (b *DBBase) WithWriter(ctx context.Context, fn func(ctx context.Context) error) error
```

Defined in: [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go)

WithWriter is [DBModel.WithWriter] for this database's reads.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `context.Context` |
| `fn` | `func(ctx context.Context) error` |

#### Returns

`error`

