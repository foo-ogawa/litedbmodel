[API](../README.md) / Conditions

# Class: Conditions\<Model\>

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Type-safe builder for query conditions.
Use array literals for static conditions, builder for dynamic construction.

## Type Parameters

| Type Parameter |
| ------ |
| `Model` |

## Constructors

### constructor

```ts
new Conditions(initial?: Conds): Conditions<Model>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Create a Conditions builder, optionally with initial conditions.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `initial?` | [`Conds`](../README.md#conds) |

## Accessors

### length

```ts
get length(): number;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Get the number of conditions.

#### Returns

`number`

## Methods

### add()

```ts
add<V>(column: Column<V, Model>, value: ComparedValue<TypeOfColumn<V>>): this;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Add a type-safe column equality condition. A list is an IN condition.

#### Type Parameters

| Type Parameter |
| ------ |
| `V` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `column` | [`Column`](../interfaces/Column.md)`<V, Model>` |
| `value` | `ComparedValue<TypeOfColumn<V>>` |

#### Returns

`this`

***

```ts
add<V, X extends string | number | object | null | undefined | SkipType>(column: Column<V, Model>, value: X & (Widened<TypeOfColumn<V>, X> | null | undefined | SkipType)): this;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Add a type-safe column equality condition. A list is an IN condition.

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

Add a type-safe column equality condition. A list is an IN condition.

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

### addRaw()

```ts
addRaw(condition: string, value?: unknown): this;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Add a raw condition with template literal (e.g., `${User.age} > ?`).

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `condition` | `string` |
| `value?` | `unknown` |

#### Returns

`this`

***

### addSql()

```ts
addSql<V>(fragment: SqlTypedFragment<V, Model>, value: Exclude<ComparedValue<TypeOfColumn<V>>, undefined>): this;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Add a type-safe sql-tagged condition.

#### Type Parameters

| Type Parameter |
| ------ |
| `V` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `fragment` | [`SqlTypedFragment`](../interfaces/SqlTypedFragment.md)`<V, Model>` |
| `value` | `Exclude<ComparedValue<TypeOfColumn<V>>, undefined>` |

#### Returns

`this`

***

```ts
addSql<V, X extends string | number | object | null | SkipType>(fragment: SqlTypedFragment<V, Model>, value: X & (Widened<TypeOfColumn<V>, X> | null | SkipType)): this;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Add a type-safe sql-tagged condition.

#### Type Parameters

| Type Parameter |
| ------ |
| `V` |
| `X extends string \| number \| object \| null \| SkipType` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `fragment` | [`SqlTypedFragment`](../interfaces/SqlTypedFragment.md)`<V, Model>` |
| `value` | `X & (Widened<TypeOfColumn<V>, X> \| null \|`[`SkipType`](../README.md#skiptype)`)` |

#### Returns

`this`

***

```ts
addSql<X>(fragment: SqlTypedFragment<any, Model>, value: Unchecked<X>): this;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Add a type-safe sql-tagged condition.

#### Type Parameters

| Type Parameter |
| ------ |
| `X` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `fragment` | [`SqlTypedFragment`](../interfaces/SqlTypedFragment.md)`<any, Model>` |
| `value` | `Unchecked<X>` |

#### Returns

`this`

***

```ts
addSql(fragment: SqlTypedFragment<any, Model>): this;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Add a type-safe sql-tagged condition.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `fragment` | [`SqlTypedFragment`](../interfaces/SqlTypedFragment.md)`<any, Model>` |

#### Returns

`this`

***

### or()

```ts
or(...condGroups: readonly (Conds | CondObject)[]): this;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Add an OR condition group.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `...condGroups` | `readonly (`[`Conds`](../README.md#conds)`\| CondObject)[]` |

#### Returns

`this`

***

### build()

```ts
build(): Conds;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Build the final array for use with find/count/delete.

#### Returns

[`Conds`](../README.md#conds)


<!--@embedoc:api_examples name="Conditions"-->
<!-- no example -->
<!--@embedoc:end-->
