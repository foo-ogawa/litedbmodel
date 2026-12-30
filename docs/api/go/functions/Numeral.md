[API](../README.md) / Numeral

# Function: Numeral()

```go
func Numeral(_ context.Context, text string) (string, error)
```

Defined in: [leaf_transport.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/leaf_transport.go)

Numeral is the `numeral` leaf: text, given for a DECIMAL column, as it is. One that writes no number fails: MySQL and SQLite
would take it for another value.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `_` | `context.Context` |
| `text` | `string` |

## Returns

`(string, error)`

