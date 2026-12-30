[API](../README.md) / WriteOutsideTransactionError

# Class: WriteOutsideTransactionError

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

Error thrown when attempting write operations outside a transaction.

## Extends

- `Error`

## Constructors

### constructor

```ts
new WriteOutsideTransactionError(operation: string, modelName?: string, ended?: boolean): WriteOutsideTransactionError;
```

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `operation` | `string` |  |
| `modelName?` | `string` |  |
| `ended?` | `boolean` | the transaction function ended its transaction with a COMMIT or a ROLLBACK of its own **Default** `false` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="operation"></a> `operation` (readonly) | `string` |  | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="modelname"></a> `modelName?` (readonly) | `string` |  | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |


<!--@embedoc:api_examples name="WriteOutsideTransactionError"-->
<!-- no example -->
<!--@embedoc:end-->
