[API](../README.md) / DateText

# Function: DateText()

```go
func DateText(_ context.Context, text string, form string) (string, error)
```

Defined in: [leaf_transport.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/leaf_transport.go)

DateText is the `dateText` leaf: time (ISO 8601 text) as `localDate` / `utcDate` (`YYYY-MM-DD`) or `localTime`
(`YYYY-MM-DD HH:MM:SS.mmm`). A time without an offset is local.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `_` | `context.Context` |
| `text` | `string` |
| `form` | `string` |

## Returns

`(string, error)`

