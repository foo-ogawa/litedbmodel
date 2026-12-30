[API](../README.md) / RelatedByText

# Function: RelatedByText()

```go
func RelatedByText[C, K, P any](ctx context.Context, row *RowGroup, name string, key *K, read func(context.Context, []K) ([]C, error), childKey func(*C) *K, ownKey func(*P) *K, equal func(context.Context, []K) ([]F__Pair[int64, K], error), always bool) ([]C, error)
```

Defined in: [relations.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/relations.go)

RelatedByText is [Related] of a relation whose key has a text, which the database may take for equal to one that is written
otherwise: equal asks it for the keys equal to those without a child ([keysToMatch], which always is of).

## Type Parameters

| Type Parameter |
| ------ |
| `C` |
| `K` |
| `P` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `context.Context` |
| `row` | `*`[`RowGroup`](../classes/RowGroup.md) |
| `name` | `string` |
| `key` | `*K` |
| `read` | `func(context.Context, []K) ([]C, error)` |
| `childKey` | `func(*C) *K` |
| `ownKey` | `func(*P) *K` |
| `equal` | `func(context.Context, []K) ([]`[`F__Pair`](../classes/F__Pair.md)`[int64, K], error)` |
| `always` | `bool` |

## Returns

`([]C, error)`

