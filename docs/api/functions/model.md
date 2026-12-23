[API](../README.md) / model

# Function: model()

```ts
function model<T extends { new (...args: unknown[]): object }>(constructor: T): T;
```

Defined in: [decorators.ts:1138](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L1138)

## Type Parameters

| Type Parameter |
| ------ |
| `T extends { new (...args: unknown[]): object }` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `constructor` | `T` |

## Returns

`T`

***

```ts
function model(tableName: string): ModelClassDecorator;
```

Defined in: [decorators.ts:1142](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L1142)

## Parameters

| Parameter | Type |
| ------ | ------ |
| `tableName` | `string` |

## Returns

[`ModelClassDecorator`](../interfaces/ModelClassDecorator.md)

***

```ts
function model(tableName: string, options: ModelOptions): ModelClassDecorator;
```

Defined in: [decorators.ts:1144](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L1144)

## Parameters

| Parameter | Type |
| ------ | ------ |
| `tableName` | `string` |
| `options` | [`ModelOptions`](../interfaces/ModelOptions.md) |

## Returns

[`ModelClassDecorator`](../interfaces/ModelClassDecorator.md)

