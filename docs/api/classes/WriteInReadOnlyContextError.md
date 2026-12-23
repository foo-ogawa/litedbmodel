[API](../README.md) / WriteInReadOnlyContextError

# Class: WriteInReadOnlyContextError

Defined in: [types.ts:505](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L505)

Error thrown when attempting write operations inside withWriter() context.

## Extends

- `Error`

## Constructors

### constructor

```ts
new WriteInReadOnlyContextError(operation: string, modelName?: string): WriteInReadOnlyContextError;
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

