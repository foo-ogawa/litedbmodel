[API](../README.md) / LimitExceededError

# Class: LimitExceededError

Defined in: [types.ts:426](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L426)

Error thrown when a query exceeds the configured limit.

## Extends

- `Error`

## Constructors

### constructor

```ts
new LimitExceededError(limit: number, actualCount: number, context: 'find' | 'relation', modelName?: string, relationName?: string): LimitExceededError;
```

Defined in: [types.ts:427](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L427)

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
| <a id="limit"></a> `limit` (readonly) | `number` |  | [types.ts:428](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L428) |
| <a id="actualcount"></a> `actualCount` (readonly) | `number` |  | [types.ts:433](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L433) |
| <a id="context"></a> `context` (readonly) | `'find' \| 'relation'` |  | [types.ts:434](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L434) |
| <a id="modelname"></a> `modelName?` (readonly) | `string` |  | [types.ts:435](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L435) |
| <a id="relationname"></a> `relationName?` (readonly) | `string` |  | [types.ts:436](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L436) |

