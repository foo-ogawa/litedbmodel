[API](../README.md) / Conditions

# Class: Conditions\<Model\>

Defined in: [Column.ts:648](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts#L648)

Type-safe builder for query conditions.
Use array literals for static conditions, builder for dynamic construction.

## Example

```typescript
// Static conditions - use array literal directly
const users = await User.find([
  [User.deleted, false],
  [User.is_active, true],
]);

// Dynamic construction - use Conditions builder
const where = new Conditions<User>();
where.add(User.deleted, false);
if (query.name) where.addRaw(`${User.name} LIKE ?`, `%${query.name}%`);
const users = await User.find(where.build());

// Mixed: initial conditions + dynamic additions
const where = new Conditions<User>([
  [User.deleted, false],
]);
if (query.active) where.add(User.is_active, true);
```

## Type Parameters

| Type Parameter |
| ------ |
| `Model` |

## Constructors

### constructor

```ts
new Conditions(initial?: Conds): Conditions<Model>;
```

Defined in: [Column.ts:654](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts#L654)

Create a Conditions builder, optionally with initial conditions.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `initial?` | `Conds` |

## Accessors

### length

```ts
get length(): number;
```

Defined in: [Column.ts:720](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts#L720)

Get the number of conditions.

#### Returns

`number`

## Methods

### add()

```ts
add<V>(column: Column<V, Model>, value: V | null | undefined): this;
```

Defined in: [Column.ts:663](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts#L663)

Add a type-safe column equality condition.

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

### addRaw()

```ts
addRaw(condition: string, value?: unknown): this;
```

Defined in: [Column.ts:671](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts#L671)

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
addSql<V>(fragment: SqlTypedFragment<V, Model>, value: V): this;
```

Defined in: [Column.ts:690](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts#L690)

Add a type-safe sql-tagged condition.

#### Example

```typescript
const where = new Conditions<User>();
where.addSql(sql`${User.age} > ?`, 18);
where.addSql(sql`${User.deleted_at} IS NULL`);
```

#### Type Parameters

| Type Parameter |
| ------ |
| `V` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `fragment` | [`SqlTypedFragment`](../interfaces/SqlTypedFragment.md)`<V, Model>` |
| `value` | `V` |

#### Returns

`this`

***

```ts
addSql(fragment: SqlTypedFragment<any, Model>): this;
```

Defined in: [Column.ts:691](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts#L691)

Add a type-safe sql-tagged condition.

#### Example

```typescript
const where = new Conditions<User>();
where.addSql(sql`${User.age} > ?`, 18);
where.addSql(sql`${User.deleted_at} IS NULL`);
```

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `fragment` | [`SqlTypedFragment`](../interfaces/SqlTypedFragment.md)`<any, Model>` |

#### Returns

`this`

***

### or()

```ts
or(...condGroups: readonly Conds[]): this;
```

Defined in: [Column.ts:705](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts#L705)

Add an OR condition group.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `...condGroups` | `readonly Conds[]` |

#### Returns

`this`

***

### build()

```ts
build(): Conds;
```

Defined in: [Column.ts:713](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts#L713)

Build the final array for use with find/count/delete.

#### Returns

`Conds`

