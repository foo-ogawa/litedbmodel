[API](../README.md) / WriteInReadOnlyContextError

# Class: WriteInReadOnlyContextError

Defined in: [types.ts:526](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L526)

Error thrown when attempting write operations inside withWriter() context.

## Extends

- `Error`

## Constructors

### constructor

```ts
new WriteInReadOnlyContextError(operation: string, modelName?: string): WriteInReadOnlyContextError;
```

Defined in: [types.ts:527](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L527)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `operation` | `string` |
| `modelName?` | `string` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="operation"></a> `operation` (readonly) | `string` |  | [types.ts:528](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L528) |
| <a id="modelname"></a> `modelName?` (readonly) | `string` |  | [types.ts:529](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L529) |

