[API](../README.md) / HexText

# Function: HexText()

```go
func HexText(_ context.Context, text string) (string, error)
```

Defined in: [leaf_transport.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/leaf_transport.go)

HexText is the `hexText` leaf: the bytes of a base64 text, in hex.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `_` | `context.Context` |
| `text` | `string` |

## Returns

`(string, error)`

