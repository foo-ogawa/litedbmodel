[API](../README.md) / Values

# Class: Values\<Model\>

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Type-safe builder for update/create value pairs.
Use array literals for static values, builder for dynamic construction.

## Type Parameters

| Type Parameter |
| ------ |
| `Model` |

## Constructors

### constructor

```ts
new Values(initial?: readonly (readonly [Column<any, Model>, unknown])[]): Values<Model>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Create a Values builder, optionally with initial pairs.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `initial?` | `readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, Model>, unknown])[]` |

## Accessors

### length

```ts
get length(): number;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Get the number of pairs.

#### Returns

`number`

## Methods

### add()

```ts
add<V>(column: Column<V, Model>, value: WriteValue<TypeOfColumn<V>> | null | undefined | SkipType): this;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Add a type-safe column-value pair.

#### Type Parameters

| Type Parameter |
| ------ |
| `V` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `column` | [`Column`](../interfaces/Column.md)`<V, Model>` |
| `value` | [`WriteValue`](../README.md#writevalue)`<TypeOfColumn<V>> \| null \| undefined \|`[`SkipType`](../README.md#skiptype) |

#### Returns

`this`

***

```ts
add<V, X extends string | number | object | null | undefined | SkipType>(column: Column<V, Model>, value: X & (Widened<TypeOfColumn<V>, X> | null | undefined | SkipType)): this;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Add a type-safe column-value pair.

#### Type Parameters

| Type Parameter |
| ------ |
| `V` |
| `X extends string \| number \| object \| null \| undefined \| SkipType` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `column` | [`Column`](../interfaces/Column.md)`<V, Model>` |
| `value` | `X & (Widened<TypeOfColumn<V>, X> \| null \| undefined \|`[`SkipType`](../README.md#skiptype)`)` |

#### Returns

`this`

***

```ts
add<X>(column: Column<any, Model>, value: Unchecked<X>): this;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Add a type-safe column-value pair.

#### Type Parameters

| Type Parameter |
| ------ |
| `X` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `column` | [`Column`](../interfaces/Column.md)`<any, Model>` |
| `value` | `Unchecked<X>` |

#### Returns

`this`

***

### build()

```ts
build(): readonly (readonly [Column<any, any>, unknown])[];
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Build the final array for use with update/create.

#### Returns

`readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, unknown])[]`


<!--@embedoc:api_examples name="Values"-->
## Examples

```ts
const values = new Values<UserModel>();
values.add(User.name, input.name);
values.add(User.email, input.email);
if (input.age !== undefined) values.add(User.age, input.age);
await DBModel.transaction(() => User.create(values.build()));

const found = await User.find([[User.name, input.name]]);
```
<!--@embedoc:end-->
