[API](../README.md) / LimitExceededError

# Class: LimitExceededError

Defined in: [types.ts:391](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L391)

Error thrown when a query exceeds the configured limit.

## Extends

- `Error`

## Constructors

### constructor

```ts
new LimitExceededError(limit: number, actualCount: number, context: 'find' | 'relation', modelName?: string, relationName?: string): LimitExceededError;
```

Defined in: [types.ts:392](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L392)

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
| <a id="limit"></a> `limit` (readonly) | `number` |  | [types.ts:393](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L393) |
| <a id="actualcount"></a> `actualCount` (readonly) | `number` |  | [types.ts:398](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L398) |
| <a id="context"></a> `context` (readonly) | `'find' \| 'relation'` |  | [types.ts:399](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L399) |
| <a id="modelname"></a> `modelName?` (readonly) | `string` |  | [types.ts:400](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L400) |
| <a id="relationname"></a> `relationName?` (readonly) | `string` |  | [types.ts:401](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L401) |

