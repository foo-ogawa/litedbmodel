[API](../README.md) / RowGroup

# Struct: RowGroup

Defined in: [relations.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/relations.go)

RowGroup is what a row keeps of the rows it was read with: the relations read for them. The generated row of a model with
relations embeds it. That of a row the application made is empty.

## Methods

### ClearRelations()

```go
func (g *RowGroup) ClearRelations()
```

Defined in: [relations.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/relations.go)

ClearRelations has the relations of a row, and of those it was read with, read again when they are next used.

