[API](../README.md) / WriteOutsideTransactionError

# Class: WriteOutsideTransactionError

Defined in: [types.ts:487](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L487)

Error thrown when attempting write operations outside a transaction.

## Extends

- `Error`

## Constructors

### constructor

```ts
new WriteOutsideTransactionError(operation: string, modelName?: string): WriteOutsideTransactionError;
```

Defined in: [types.ts:488](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L488)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `operation` | `string` |
| `modelName?` | `string` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="operation"></a> `operation` (readonly) | `string` |  | [types.ts:489](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L489) |
| <a id="modelname"></a> `modelName?` (readonly) | `string` |  | [types.ts:490](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L490) |

