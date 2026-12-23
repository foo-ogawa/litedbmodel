[API](../README.md) / LimitExceededError

# Class: LimitExceededError

Defined in: [types.ts:431](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L431)

Error thrown when a query exceeds the configured limit.

## Extends

- `Error`

## Constructors

### constructor

```ts
new LimitExceededError(limit: number, actualCount: number, context: 'find' | 'relation', modelName?: string, relationName?: string): LimitExceededError;
```

Defined in: [types.ts:432](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L432)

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
| <a id="limit"></a> `limit` (readonly) | `number` |  | [types.ts:433](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L433) |
| <a id="actualcount"></a> `actualCount` (readonly) | `number` |  | [types.ts:438](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L438) |
| <a id="context"></a> `context` (readonly) | `'find' \| 'relation'` |  | [types.ts:439](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L439) |
| <a id="modelname"></a> `modelName?` (readonly) | `string` |  | [types.ts:440](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L440) |
| <a id="relationname"></a> `relationName?` (readonly) | `string` |  | [types.ts:441](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L441) |

