[API](../README.md) / WriteInReadOnlyContextError

# Class: WriteInReadOnlyContextError

Defined in: [types.ts:523](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L523)

Error thrown when attempting write operations inside withWriter() context.

## Extends

- `Error`

## Constructors

### constructor

```ts
new WriteInReadOnlyContextError(operation: string, modelName?: string): WriteInReadOnlyContextError;
```

Defined in: [types.ts:524](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L524)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `operation` | `string` |
| `modelName?` | `string` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="operation"></a> `operation` (readonly) | `string` |  | [types.ts:525](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L525) |
| <a id="modelname"></a> `modelName?` (readonly) | `string` |  | [types.ts:526](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L526) |

