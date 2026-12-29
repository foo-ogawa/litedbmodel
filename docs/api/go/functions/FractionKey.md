[API](../README.md) / FractionKey

# Function: FractionKey()

```go
func FractionKey(_ context.Context, text string) (string, error)
```

Defined in: [leaf_transport.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/leaf_transport.go)

FractionKey is the `fractionKey` leaf: the text of a DECIMAL or a time in a key, as the database compares it: without the
zeros its column writes at the end of the fraction.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `_` | `context.Context` |
| `text` | `string` |

## Returns

`(string, error)`

