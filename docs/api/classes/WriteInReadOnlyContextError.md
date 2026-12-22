[API](../README.md) / WriteInReadOnlyContextError

# Class: WriteInReadOnlyContextError

Defined in: [types.ts:500](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L500)

Error thrown when attempting write operations inside withWriter() context.

## Extends

- `Error`

## Constructors

### constructor

```ts
new WriteInReadOnlyContextError(operation: string, modelName?: string): WriteInReadOnlyContextError;
```

Defined in: [types.ts:501](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L501)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `operation` | `string` |
| `modelName?` | `string` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="operation"></a> `operation` (readonly) | `string` |  | [types.ts:502](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L502) |
| <a id="modelname"></a> `modelName?` (readonly) | `string` |  | [types.ts:503](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L503) |

