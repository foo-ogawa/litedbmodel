[API](../README.md) / PairOf

# Function: PairOf()

```go
func PairOf[A, B any](a *A, b *B) *F__Pair[A, B]
```

Defined in: [relations.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/relations.go)

PairOf is the key of two values, nil when one of them is.

## Type Parameters

| Type Parameter |
| ------ |
| `A` |
| `B` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `a` | `*A` |
| `b` | `*B` |

## Returns

`*`[`F__Pair`](../classes/F__Pair.md)`[A, B]`

