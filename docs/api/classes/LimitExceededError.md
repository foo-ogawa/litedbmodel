[API](../README.md) / LimitExceededError

# Class: LimitExceededError

Defined in: [types.ts:393](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L393)

Error thrown when a query exceeds the configured limit.

## Extends

- `Error`

## Constructors

### constructor

```ts
new LimitExceededError(limit: number, actualCount: number, context: 'find' | 'relation', modelName?: string, relationName?: string): LimitExceededError;
```

Defined in: [types.ts:394](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L394)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `limit` | `number` |
| `actualCount` | `number` |
| `context` | `'find' \| 'relation'` |
| `modelName?` | `string` |
| `relationName?` | `string` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="limit"></a> `limit` (readonly) | `number` |  | [types.ts:395](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L395) |
| <a id="actualcount"></a> `actualCount` (readonly) | `number` |  | [types.ts:400](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L400) |
| <a id="context"></a> `context` (readonly) | `'find' \| 'relation'` |  | [types.ts:401](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L401) |
| <a id="modelname"></a> `modelName?` (readonly) | `string` |  | [types.ts:402](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L402) |
| <a id="relationname"></a> `relationName?` (readonly) | `string` |  | [types.ts:403](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L403) |

