[API](../README.md) / SqlOutsideScopeError

# Struct: SqlOutsideScopeError

Defined in: [tx_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/tx_options.go)

SqlOutsideScopeError is the error of a statement issued on an ExecutionContext that has no connection
scope: a connection is only taken inside a scope. Test it with errors.As.

## Methods

### Error()

```go
func (SqlOutsideScopeError) Error() string
```

Defined in: [tx_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/tx_options.go)


#### Returns

`string`

