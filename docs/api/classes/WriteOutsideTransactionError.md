[API](../README.md) / WriteOutsideTransactionError

# Class: WriteOutsideTransactionError

Defined in: [types.ts:482](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L482)

Error thrown when attempting write operations outside a transaction.

## Extends

- `Error`

## Constructors

### constructor

```ts
new WriteOutsideTransactionError(operation: string, modelName?: string): WriteOutsideTransactionError;
```

Defined in: [types.ts:483](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L483)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `operation` | `string` |
| `modelName?` | `string` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="operation"></a> `operation` (readonly) | `string` |  | [types.ts:484](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L484) |
| <a id="modelname"></a> `modelName?` (readonly) | `string` |  | [types.ts:485](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L485) |

