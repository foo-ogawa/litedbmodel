[API](../README.md) / LikeText

# Function: LikeText()

```go
func LikeText(_ context.Context, text string, front bool, back bool) (string, error)
```

Defined in: [leaf_transport.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/leaf_transport.go)

LikeText is the `likeText` leaf: `\` before each `%`, `_` and `\`, then `%` before it when front and after it
when back.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `_` | `context.Context` |
| `text` | `string` |
| `front` | `bool` |
| `back` | `bool` |

## Returns

`(string, error)`

