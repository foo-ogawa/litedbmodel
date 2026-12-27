[API](../README.md) / ModelClassDecorator

# Interface: ModelClassDecorator

Defined in: [decorators.ts:1136](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L1136)

A class decorator that works under both protocols.

## Call Signature

```ts
<T extends { new (...args: unknown[]): object }>(constructor: T): T;
```

Defined in: [decorators.ts:1137](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L1137)

### Type Parameters

| Type Parameter |
| ------ |
| `T extends { new (...args: unknown[]): object }` |

### Parameters

| Parameter | Type |
| ------ | ------ |
| `constructor` | `T` |

### Returns

`T`

***

```ts
<T extends { new (...args: unknown[]): object }>(value: T, context: ClassDecoratorContext): T;
```

Defined in: [decorators.ts:1138](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L1138)

### Type Parameters

| Type Parameter |
| ------ |
| `T extends { new (...args: unknown[]): object }` |

### Parameters

| Parameter | Type |
| ------ | ------ |
| `value` | `T` |
| `context` | `ClassDecoratorContext` |

### Returns

`T`

