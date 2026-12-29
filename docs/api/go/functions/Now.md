[API](../README.md) / Now

# Function: Now()

```go
func Now(_ context.Context) (string, error)
```

Defined in: [leaf_transport.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/leaf_transport.go)

Now is the `now` leaf: the current time in UTC, as ISO 8601 text with milliseconds and `Z`.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `_` | `context.Context` |

## Returns

`(string, error)`

