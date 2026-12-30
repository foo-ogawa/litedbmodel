[API](../README.md) / AcquiredConnection

# Struct: AcquiredConnection

Defined in: [acquired_connection.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/acquired_connection.go)

AcquiredConnection is a connection the application has taken, to open transactions on ([TransactionOptions].Connection):
the writer connection a transaction would take ([DBModel.AcquireConnection]), or one of the application's own
([ConnectionOf]).

## Methods

### Release()

```go
func (c *AcquiredConnection) Release(failure error)
```

Defined in: [acquired_connection.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/acquired_connection.go)

Release ends the use of the connection, once, however often it is called. With a failure it drops the connection, and what
follows in the scope runs on another one.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `failure` | `error` |

