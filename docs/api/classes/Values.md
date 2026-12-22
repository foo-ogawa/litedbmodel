[API](../README.md) / Values

# Class: Values\<Model\>

Defined in: [Column.ts:580](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Column.ts#L580)

Type-safe builder for update/create value pairs.
Use array literals for static values, builder for dynamic construction.

## Example

```typescript
// Static values - use array literal directly (type-checked)
await User.create([
  [User.name, 'John'],
  [User.email, 'john@example.com'],
]);

// Dynamic construction - use Values builder
const updates = new Values<User>();
if (body.name) updates.add(User.name, body.name);
if (body.email) updates.add(User.email, body.email);
await User.update([[User.id, id]], updates.build());

// Mixed: initial values + dynamic additions
const values = new Values<User>([
  [User.created_at, new Date()],
]);
if (body.name) values.add(User.name, body.name);
await User.create(values.build());
```

## Type Parameters

| Type Parameter |
| ------ |
| `Model` |

## Constructors

### constructor

```ts
new Values(initial?: readonly (readonly [Column<any, Model>, unknown])[]): Values<Model>;
```

Defined in: [Column.ts:586](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Column.ts#L586)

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

Defined in: [Column.ts:610](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Column.ts#L610)

Get the number of pairs.

#### Returns

`number`

## Methods

### add()

```ts
add<V>(column: Column<V, Model>, value: V | null | undefined): this;
```

Defined in: [Column.ts:595](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Column.ts#L595)

Add a type-safe column-value pair.

#### Type Parameters

| Type Parameter |
| ------ |
| `V` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `column` | [`Column`](../interfaces/Column.md)`<V, Model>` |
| `value` | `V \| null \| undefined` |

#### Returns

`this`

***

### build()

```ts
build(): readonly (readonly [Column<any, any>, unknown])[];
```

Defined in: [Column.ts:603](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Column.ts#L603)

Build the final array for use with update/create.

#### Returns

`readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, unknown])[]`

