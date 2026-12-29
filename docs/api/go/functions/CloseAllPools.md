[API](../README.md) / CloseAllPools

# Function: CloseAllPools()

```go
func CloseAllPools() error
```

Defined in: [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go)

CloseAllPools closes the pools of every database of [DBModel.SetConfig] and [DBModel.CreateDBBase] and
forgets the configuration: a statement after it fails with "no database configured" until SetConfig or
CreateDBBase configures a database again. A connection a request scope still holds is closed when the scope
returns it. The pools of [BuildRoutingConfig] are closed by their own [BuiltRouting.Close], and a *sql.DB
the application opened stays open. It returns the first failure, after trying every pool.

## Returns

`error`

