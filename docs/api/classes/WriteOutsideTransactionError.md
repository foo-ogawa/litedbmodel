[API](../README.md) / WriteOutsideTransactionError

# Class: WriteOutsideTransactionError

Defined in: [types.ts:505](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L505)

Error thrown when attempting write operations outside a transaction.

## Extends

- `Error`

## Constructors

### constructor

```ts
new WriteOutsideTransactionError(operation: string, modelName?: string): WriteOutsideTransactionError;
```

Defined in: [types.ts:506](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L506)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `operation` | `string` |
| `modelName?` | `string` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="operation"></a> `operation` (readonly) | `string` |  | [types.ts:507](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L507) |
| <a id="modelname"></a> `modelName?` (readonly) | `string` |  | [types.ts:508](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L508) |

