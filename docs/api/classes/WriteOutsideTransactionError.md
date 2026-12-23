[API](../README.md) / WriteOutsideTransactionError

# Class: WriteOutsideTransactionError

Defined in: [types.ts:508](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L508)

Error thrown when attempting write operations outside a transaction.

## Extends

- `Error`

## Constructors

### constructor

```ts
new WriteOutsideTransactionError(operation: string, modelName?: string): WriteOutsideTransactionError;
```

Defined in: [types.ts:509](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L509)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `operation` | `string` |
| `modelName?` | `string` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="operation"></a> `operation` (readonly) | `string` |  | [types.ts:510](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L510) |
| <a id="modelname"></a> `modelName?` (readonly) | `string` |  | [types.ts:511](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L511) |

