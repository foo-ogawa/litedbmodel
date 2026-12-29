[API](../README.md) / ModelClassDecorator

# Interface: ModelClassDecorator

Defined in: [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts)

A class decorator that works under both protocols.

## Call Signature

```ts
<T extends { new (...args: unknown[]): object }>(constructor: T): T;
```

Defined in: [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts)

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

Defined in: [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts)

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


<!--@embedoc:api_examples name="ModelClassDecorator"-->
<!-- no example -->
<!--@embedoc:end-->
