[API](../README.md) / Related

# Function: Related()

```go
func Related[C, K, P any](ctx context.Context, row *RowGroup, name string, key *K, read func(context.Context, []K) ([]C, error), childKey func(*C) *K, ownKey func(*P) *K) ([]C, error)
```

Defined in: [relations.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/relations.go)

Related is the children the row of key has in the relation name. They are read when a row first uses the relation, by
read, for all the rows it was read with, whose keys ownKey gives; childKey is the key a child is of. Those that ask while
they are being read wait for them. A failure is not kept. A nil key has none, and sends nothing. A row whose key was
changed since the relation was read reads for itself.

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

## Returns

`([]C, error)`

