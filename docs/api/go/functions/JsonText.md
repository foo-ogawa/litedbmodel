[API](../README.md) / JsonText

# Function: JsonText()

```go
func JsonText(_ context.Context, value any, omit string) (string, error)
```

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

JsonText is the `jsonText` leaf: value as the text of a JSON document, without the fields of omit (paths, joined
with `,`) that are null.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `_` | `context.Context` |
| `value` | `any` |
| `omit` | `string` |

## Returns

`(string, error)`

