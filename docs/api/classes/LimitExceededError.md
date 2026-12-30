[API](../README.md) / LimitExceededError

# Class: LimitExceededError

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

Error thrown when a query exceeds the configured limit.

## Extends

- `Error`

## Constructors

### constructor

```ts
new LimitExceededError(limit: number, actualCount: number, context: 'find' | 'relation', modelName?: string, relationName?: string): LimitExceededError;
```

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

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
| <a id="limit"></a> `limit` (readonly) | `number` |  | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="actualcount"></a> `actualCount` (readonly) | `number` |  | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="context"></a> `context` (readonly) | `'find' \| 'relation'` |  | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="modelname"></a> `modelName?` (readonly) | `string` |  | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="relationname"></a> `relationName?` (readonly) | `string` |  | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |

## Accessors

### count

```ts
get count(): number;
```

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

`actualCount`

#### Returns

`number`

***

### model

```ts
get model(): string | undefined;
```

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

`modelName`

#### Returns

`string | undefined`

***

### relation

```ts
get relation(): string | undefined;
```

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

`relationName`

#### Returns

`string | undefined`


<!--@embedoc:api_examples name="LimitExceededError"-->
<!-- no example -->
<!--@embedoc:end-->
