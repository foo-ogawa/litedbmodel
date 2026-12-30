[API](../README.md) / NewRows

# Function: NewRows()

```go
func NewRows(rows []map[string]any) (Rows, error)
```

Defined in: [rows.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/rows.go)

NewRows makes the rows a middleware returns in place of the statement's own.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `rows` | `[]map[string]any` |

## Returns

`(`[`Rows`](../classes/Rows.md)`, error)`

