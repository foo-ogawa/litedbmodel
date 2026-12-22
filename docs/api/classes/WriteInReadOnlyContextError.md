[API](../README.md) / WriteInReadOnlyContextError

# Class: WriteInReadOnlyContextError

Defined in: [types.ts:461](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L461)

Error thrown when attempting write operations inside withWriter() context.

## Extends

- `Error`

## Constructors

### constructor

```ts
new WriteInReadOnlyContextError(operation: string, modelName?: string): WriteInReadOnlyContextError;
```

Defined in: [types.ts:462](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L462)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `operation` | `string` |
| `modelName?` | `string` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="operation"></a> `operation` (readonly) | `string` |  | [types.ts:463](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L463) |
| <a id="modelname"></a> `modelName?` (readonly) | `string` |  | [types.ts:464](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L464) |

