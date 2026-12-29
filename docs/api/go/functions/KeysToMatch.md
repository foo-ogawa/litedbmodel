[API](../README.md) / KeysToMatch

# Function: KeysToMatch()

```go
func KeysToMatch[K any](_ context.Context, keys []K, childKeys []*K, always bool) ([]K, error)
```

Defined in: [relations.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/relations.go)

KeysToMatch is the `keysToMatch` leaf ([keysToMatch]).

## Type Parameters

| Type Parameter |
| ------ |
| `K` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `_` | `context.Context` |
| `keys` | `[]K` |
| `childKeys` | `[]*K` |
| `always` | `bool` |

## Returns

`([]K, error)`

