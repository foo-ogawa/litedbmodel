[API](../README.md) / RelationDecorator

# Interface: RelationDecorator\<Value\>

Defined in: [decorators.ts:374](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L374)

What a relation decorator may be applied to, under either protocol.

## Type Parameters

| Type Parameter |
| ------ |
| `Value` |

## Call Signature

```ts
<This extends Partial<Record<Key, Value>>, Key extends string | symbol>(target: This, propertyKey: Key): void;
```

Defined in: [decorators.ts:375](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L375)

### Type Parameters

| Type Parameter |
| ------ |
| `This extends Partial<Record<Key, Value>>` |
| `Key extends string \| symbol` |

### Parameters

| Parameter | Type |
| ------ | ------ |
| `target` | `This` |
| `propertyKey` | `Key` |

### Returns

`void`

***

```ts
<This>(value: undefined, context: ClassFieldDecoratorContext<This, Value>): void;
```

Defined in: [decorators.ts:379](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L379)

### Type Parameters

| Type Parameter |
| ------ |
| `This` |

### Parameters

| Parameter | Type |
| ------ | ------ |
| `value` | `undefined` |
| `context` | `ClassFieldDecoratorContext<This, Value>` |

### Returns

`void`

