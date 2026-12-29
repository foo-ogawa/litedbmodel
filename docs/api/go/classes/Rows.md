[API](../README.md) / Rows

# Struct: Rows

Defined in: [rows.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/rows.go)

Rows are the rows a statement read, as a middleware receives them. Handing them on costs nothing: a row is made
into a map only by [Rows.Maps].

## Methods

### Len()

```go
func (r Rows) Len() int
```

Defined in: [rows.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/rows.go)

Len is the number of rows.

#### Returns

`int`

***

### Maps()

```go
func (r Rows) Maps() []map[string]any
```

Defined in: [rows.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/rows.go)

Maps is each row as column name → value: string, int64, float64, bool, nil, or []any for an array column. Of two
columns of one name it holds the later one.

#### Returns

`[]map[string]any`

