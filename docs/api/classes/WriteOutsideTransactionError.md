[API](../README.md) / WriteOutsideTransactionError

# Class: WriteOutsideTransactionError

Defined in: [types.ts:425](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L425)

Error thrown when attempting write operations outside a transaction.

## Extends

- `Error`

## Constructors

### constructor

```ts
new WriteOutsideTransactionError(operation: string, modelName?: string): WriteOutsideTransactionError;
```

Defined in: [types.ts:426](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L426)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `operation` | `string` |
| `modelName?` | `string` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="operation"></a> `operation` (readonly) | `string` |  | [types.ts:427](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L427) |
| <a id="modelname"></a> `modelName?` (readonly) | `string` |  | [types.ts:428](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L428) |

