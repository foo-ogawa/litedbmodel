[API](../README.md) / Column

# Interface: Column\<ValueType, ModelType\>

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Type-safe column reference as a callable function.

## Type Parameters

| Type Parameter | Description |
| ------ | ------ |
| `ValueType = unknown` | The TypeScript type of the column value |
| `ModelType = unknown` | The model class this column belongs to (for relation type safety)<br><br>- Call `User.id()` to get the column name as a string (for computed property keys) - Use `asc()` / `desc()` (and the NULLS FIRST / LAST variants) to order by the column - Use in template literals: `${User.id}` (calls toString()) |

## Call Signature

```ts
(): string;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Call to get column name as string (for computed property keys)

### Returns

`string`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="columnname"></a> `columnName` (readonly) | `string` | The database column name | [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts) |
| <a id="propertyname"></a> `propertyName` (readonly) | `string` | The property name on the model class (may differ from columnName) | [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts) |
| <a id="tablename"></a> `tableName` (readonly) | `string` | The database table name | [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts) |
| <a id="modelname"></a> `modelName` (readonly) | `string` | The model class name (for debugging and static analysis) | [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts) |
| <a id="_brand"></a> `_brand` (readonly) | `'Column'` | Brand for type discrimination - enables static analysis to distinguish from regular variables | [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts) |
| <a id="sqlcast"></a> `sqlCast?` (readonly) | `string` | SQL type for automatic casting in conditions (e.g., 'uuid') | [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts) |
| <a id="serialize"></a> `serialize?` (readonly) | `(value: unknown, typeCast?: DriverTypeCast) => unknown` | The column family's serializer: a condition value binds exactly as a written value does | [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts) |
| <a id="__model"></a> `__model?` (readonly) | `ModelType` | Phantom type for model association (compile-time only, not used at runtime) | [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts) |

## Methods

### eq()

```ts
eq(value: ValueType): Record<string, ValueType | DBCast>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Equal condition (column = value)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `value` | `ValueType` |

#### Returns

`Record<string, ValueType |`[`DBCast`](../classes/DBCast.md)`>`

***

### ne()

```ts
ne(value: ValueType): Record<string, ValueType | DBCast>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Not equal condition (column != value)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `value` | `ValueType` |

#### Returns

`Record<string, ValueType |`[`DBCast`](../classes/DBCast.md)`>`

***

### gt()

```ts
gt(value: ValueType): Record<string, ValueType | DBCast>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Greater than condition (column > value)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `value` | `ValueType` |

#### Returns

`Record<string, ValueType |`[`DBCast`](../classes/DBCast.md)`>`

***

### gte()

```ts
gte(value: ValueType): Record<string, ValueType | DBCast>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Greater than or equal condition (column >= value)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `value` | `ValueType` |

#### Returns

`Record<string, ValueType |`[`DBCast`](../classes/DBCast.md)`>`

***

### lt()

```ts
lt(value: ValueType): Record<string, ValueType | DBCast>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Less than condition (column < value)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `value` | `ValueType` |

#### Returns

`Record<string, ValueType |`[`DBCast`](../classes/DBCast.md)`>`

***

### lte()

```ts
lte(value: ValueType): Record<string, ValueType | DBCast>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Less than or equal condition (column <= value)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `value` | `ValueType` |

#### Returns

`Record<string, ValueType |`[`DBCast`](../classes/DBCast.md)`>`

***

### like()

```ts
like(pattern: string): Record<string, string>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

LIKE condition (column LIKE pattern)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `pattern` | `string` |

#### Returns

`Record<string, string>`

***

### notLike()

```ts
notLike(pattern: string): Record<string, string>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

NOT LIKE condition (column NOT LIKE pattern)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `pattern` | `string` |

#### Returns

`Record<string, string>`

***

### ilike()

```ts
ilike(pattern: string): Record<string, string>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

ILIKE condition (case-insensitive LIKE, PostgreSQL specific)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `pattern` | `string` |

#### Returns

`Record<string, string>`

***

### between()

```ts
between(from: ValueType, to: ValueType): Record<string, [ValueType, ValueType]>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

BETWEEN condition (column BETWEEN from AND to)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `from` | `ValueType` |
| `to` | `ValueType` |

#### Returns

`Record<string, [ValueType, ValueType]>`

***

### in()

```ts
in(values: ValueType[]): Record<string, DBArrayValue | DBCastArray>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

IN condition (column IN (values))
Note: Arrays are automatically converted to IN clause by litedbmodel

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `values` | `ValueType[]` |

#### Returns

`Record<string,`[`DBArrayValue`](../classes/DBArrayValue.md)`|`[`DBCastArray`](../classes/DBCastArray.md)`>`

***

### notIn()

```ts
notIn(values: ValueType[]): Record<string, ValueType[] | DBCastArray>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

NOT IN condition (column NOT IN (values))

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `values` | `ValueType[]` |

#### Returns

`Record<string, ValueType[] |`[`DBCastArray`](../classes/DBCastArray.md)`>`

***

### isNull()

```ts
isNull(): Record<string, true>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

IS NULL condition

#### Returns

`Record<string, true>`

***

### isNotNull()

```ts
isNotNull(): Record<string, true>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

IS NOT NULL condition

#### Returns

`Record<string, true>`

***

### asc()

```ts
asc(): OrderColumn<ModelType>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Ascending order

#### Returns

`OrderColumn<ModelType>`

***

### desc()

```ts
desc(): OrderColumn<ModelType>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Descending order

#### Returns

`OrderColumn<ModelType>`

***

### ascNullsFirst()

```ts
ascNullsFirst(): OrderColumn<ModelType>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Ascending order with NULLS FIRST

#### Returns

`OrderColumn<ModelType>`

***

### ascNullsLast()

```ts
ascNullsLast(): OrderColumn<ModelType>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Ascending order with NULLS LAST

#### Returns

`OrderColumn<ModelType>`

***

### descNullsFirst()

```ts
descNullsFirst(): OrderColumn<ModelType>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Descending order with NULLS FIRST

#### Returns

`OrderColumn<ModelType>`

***

### descNullsLast()

```ts
descNullsLast(): OrderColumn<ModelType>;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Descending order with NULLS LAST

#### Returns

`OrderColumn<ModelType>`

***

### toString()

```ts
toString(): string;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Returns column name (for template literals)

#### Returns

`string`


<!--@embedoc:api_examples name="Column"-->
<!-- no example -->
<!--@embedoc:end-->
