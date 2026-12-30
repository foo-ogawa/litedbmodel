# litedbmodel API Reference

<!--@embedoc:package_version-->
**Version:** litedbmodel **2.4.0**
<!--@embedoc:end-->

<!--@embedoc:explanation id="DOC-92"-->
The public API of the `litedbmodel` package, generated from the sources by `npm run docs`. For how to
use it, start with [Usage](../usage.md). The language runtimes have their own references:
[Python](python/README.md), [PHP](php/README.md), [Go](go/README.md), [Rust](rust/README.md).
<!--@embedoc:end-->

<!--@embedoc:api_index-->
## Classes

### Core

- [DBModel](classes/DBModel.md)

### Column

- [Values](classes/Values.md)
- [Conditions](classes/Conditions.md)

### Middleware

- [Middleware](classes/Middleware.md)

### Errors

- [LimitExceededError](classes/LimitExceededError.md)
- [TransactionClosedError](classes/TransactionClosedError.md)
- [TransactionRolledBackError](classes/TransactionRolledBackError.md)
- [WriteOutsideTransactionError](classes/WriteOutsideTransactionError.md)
- [SqlOutsideScopeError](classes/SqlOutsideScopeError.md)
- [WriteInReadOnlyContextError](classes/WriteInReadOnlyContextError.md)

### Other

- [DBHandler](classes/DBHandler.md)
- [DBImmediateValue](classes/DBImmediateValue.md)
- [DBNullValue](classes/DBNullValue.md)
- [DBNotNullValue](classes/DBNotNullValue.md)
- [DBBoolValue](classes/DBBoolValue.md)
- [DBArrayValue](classes/DBArrayValue.md)
- [DBDynamicValue](classes/DBDynamicValue.md)
- [DBRawValue](classes/DBRawValue.md)
- [DBCast](classes/DBCast.md)
- [DBCastArray](classes/DBCastArray.md)
- [DBParentRef](classes/DBParentRef.md)
- [DBSubquery](classes/DBSubquery.md)
- [DBExists](classes/DBExists.md)
- [SqlRaw](classes/SqlRaw.md)
- [SqlRef](classes/SqlRef.md)

## Interfaces

### Decorators

- [RelationDecoratorOptions](interfaces/RelationDecoratorOptions.md)
- [ColumnDecorator](interfaces/ColumnDecorator.md)
- [RelationDecorator](interfaces/RelationDecorator.md)
- [ModelClassDecorator](interfaces/ModelClassDecorator.md)

### Types

- [PkeyResult](interfaces/PkeyResult.md)
- [ModelOptions](interfaces/ModelOptions.md)
- [DBConfigOptions](interfaces/DBConfigOptions.md)
- [LimitConfig](interfaces/LimitConfig.md)

### Other

- [Column](interfaces/Column.md)
- [ExecuteResult](interfaces/ExecuteResult.md)
- [MiddlewareConfig](interfaces/MiddlewareConfig.md)
- [CreatedMiddlewareClass](interfaces/CreatedMiddlewareClass.md)
- [SqlFragment](interfaces/SqlFragment.md)
- [SqlTypedFragment](interfaces/SqlTypedFragment.md)
- [SqlCondition](interfaces/SqlCondition.md)
- [ColumnOptions](interfaces/ColumnOptions.md)
- [DBConnection](interfaces/DBConnection.md)
- [GenerateSpec](interfaces/GenerateSpec.md)
- [LowerSpec](interfaces/LowerSpec.md)
- [Mysql2ConnectionOptions](interfaces/Mysql2ConnectionOptions.md)
- [PostgresSslOptions](interfaces/PostgresSslOptions.md)
- [PostgresConnectionOptions](interfaces/PostgresConnectionOptions.md)
- [DBConfig](interfaces/DBConfig.md)
- [SelectOptions](interfaces/SelectOptions.md)
- [InsertOptions](interfaces/InsertOptions.md)
- [UpdateOptions](interfaces/UpdateOptions.md)
- [DeleteOptions](interfaces/DeleteOptions.md)
- [UpdateManyOptions](interfaces/UpdateManyOptions.md)
- [TransactionOptions](interfaces/TransactionOptions.md)
- [Logger](interfaces/Logger.md)

## Type Aliases

### Decorators

#### KeyPair

```ts
type KeyPair = readonly [Column<unknown, unknown>, Column<unknown, unknown>];
```

Defined in: [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts)

Key pair: [sourceKey, targetKey]

***

#### CompositeKeyPairs

```ts
type CompositeKeyPairs = readonly KeyPair[];
```

Defined in: [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts)

Composite key pairs: [[sourceKey1, targetKey1], [sourceKey2, targetKey2], ...]

***

#### KeysFactory

```ts
type KeysFactory = () => KeyPair | CompositeKeyPairs;
```

Defined in: [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts)

Factory function that returns key pair(s)

### Column

#### WriteValue

```ts
type WriteValue<V> = V | DBImmediateValue | DBDynamicValue | (V extends string ? Date | bigint : V extends bigint ? number : never);
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

What a column ACCEPTS on write, given the type it READS BACK.

A `@column.datetime()` / `.date()` / `.decimal()` column reads a string, the column's own textual form, but the write
path still takes the JS value that string stands for: a `Date` goes through the driver's dialect-specific datetime
serializer (MySQL wants a local `YYYY-MM-DD HH:mm:ss`, PostgreSQL an ISO instant, and getting that right is the
library's job, not the caller's), and a `bigint` is written as its exact digits. TypeScript cannot tell those columns
from a plain text one, so the widening applies to every string column.
An integer column reads a `bigint`, and takes a `number` too. Every column takes `dbNow()`, `dbRaw()` and `dbDynamic()`.

##### Type Parameters

| Type Parameter |
| ------ |
| `V` |

### Other

#### OrderSpec

```ts
type OrderSpec = OrderColumn | OrderColumn[];
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Type-safe ORDER BY specification (no raw strings allowed).
Use for DEFAULT_ORDER and relation order parameters.

***

#### SkipType

```ts
type SkipType = typeof SKIP;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

***

#### CondElementOf

```ts
type CondElementOf<M> = | CondOf<M>
  | OrElement<M>
  | SkipType
  | SqlCondition<ModelInstance<M>>    // Pattern B / value-free condition
  | SqlTypedFragment<any, ModelInstance<M>>  // Value-free condition (IS NULL)
  | SqlFragment;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

One condition of the model `M`: what an element of [`CondsOf`](#condsof) is.

##### Type Parameters

| Type Parameter |
| ------ |
| `M` |

***

#### Conds

```ts
type Conds = readonly CondElement[];
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

> **Deprecated** Use CondsOf<M> for type-safe conditions

Array of condition elements (legacy).

***

#### CondsOf

```ts
type CondsOf<M> = readonly CondElementOf<M>[];
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Type-safe array of condition elements for a specific model.
Use SKIP to conditionally exclude conditions.

##### Type Parameters

| Type Parameter | Description |
| ------ | ------ |
| `M` | The model class type |

***

#### ConditionObject

```ts
type ConditionObject = Record<string, ConditionValue>;
```

Defined in: [DBConditions.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBConditions.ts)

Conditions by their keys, a column or the text of a condition, with their values.

***

#### NextFind

```ts
type NextFind<T extends typeof DBModel> = (
  conditions: Conds,
  options?: SelectOptions
) => Promise<InstanceType<T>[]>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Calls the next `find` in the chain.

##### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

***

#### NextFindOne

```ts
type NextFindOne<T extends typeof DBModel> = (
  conditions: Conds,
  options?: SelectOptions
) => Promise<InstanceType<T> | null>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Calls the next `findOne` in the chain.

##### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

***

#### NextFindById

```ts
type NextFindById<T extends typeof DBModel> = (
  id: unknown | PkeyResult,
  options?: SelectOptions
) => Promise<InstanceType<T>[]>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Calls the next `findById` in the chain.

##### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

***

#### NextCount

```ts
type NextCount = (
  conditions: Conds
) => Promise<number>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Calls the next `count` in the chain.

***

#### NextCreate

```ts
type NextCreate = (
  pairs: readonly (readonly [Column<any, any>, any])[],
  options?: InsertOptions
) => Promise<PkeyResult | null>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Calls the next `create` in the chain.

***

#### NextCreateMany

```ts
type NextCreateMany = (
  pairsArray: readonly (readonly (readonly [Column<any, any>, any])[])[],
  options?: InsertOptions
) => Promise<PkeyResult | null>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Calls the next `createMany` in the chain.

***

#### NextUpdate

```ts
type NextUpdate = (
  conditions: Conds,
  values: readonly (readonly [Column<any, any>, any])[],
  options?: UpdateOptions
) => Promise<PkeyResult | null>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Calls the next `update` in the chain.

***

#### NextUpdateMany

```ts
type NextUpdateMany = (
  records: readonly (readonly (readonly [Column<any, any>, any])[])[],
  options?: UpdateManyOptions
) => Promise<PkeyResult | null>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Calls the next `updateMany` in the chain.

***

#### NextDelete

```ts
type NextDelete = (
  conditions: Conds,
  options?: DeleteOptions
) => Promise<PkeyResult | null>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Calls the next `delete` in the chain.

***

#### NextExecute

```ts
type NextExecute = (
  sql: string,
  params?: unknown[]
) => Promise<ExecuteResult>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Runs the statement through the next `execute` hook and returns its result.

***

#### NextQuery

```ts
type NextQuery<T extends typeof DBModel> = (
  sql: string,
  params?: unknown[]
) => Promise<InstanceType<T>[]>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Calls the next `query` in the chain.

##### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

***

#### MiddlewareClass

```ts
type MiddlewareClass = { getCurrentContext(): object };
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

A middleware class as [`DBModel.use`](classes/DBModel.md#use) registers it: one that extends Middleware, or one made by [`createMiddleware`](functions/createMiddleware.md).

##### Methods

###### getCurrentContext()

```ts
getCurrentContext(): object;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

###### Returns

`object`

***

#### SqlInterpolation

```ts
type SqlInterpolation = | Column<any, any>
  | SqlRaw
  | SqlRef
  | DBParentRef
  | SqlFragment
  | SqlCondition<any>
  | SqlTypedFragment<any, any>
  | number
  | string
  | boolean
  | Date
  | bigint
  | null
  | undefined
  | readonly number[]
  | readonly string[]
  | readonly bigint[]
  | readonly boolean[]
  | readonly Date[]
  | { TABLE_NAME: string }
  | { getTableName(): string };
```

Defined in: [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts)

Union of all types allowed as interpolated values in `sql` tagged templates.

## Variables

### Decorators

#### column

```ts
const column: ((_columnNameOrOptions?: string | ColumnOptions | undefined) => never) & { text: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<string | null | undefined>; decimal: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<string | null | undefined>; boolean: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<boolean | null | undefined>; float: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<number | null | undefined>; number: (_columnNameOrOptions?: string | ColumnOptions | undefined) => never; bigint: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<bigint | null | undefined>; datetime: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<string | null | undefined>; date: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<string | null | undefined>; stringArray: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<string[] | null | undefined>; intArray: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<number[] | null | undefined>; bigintArray: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<(bigint | null)[] | null | undefined>; numericArray: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<(number | null)[] | null | undefined>; booleanArray: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<(boolean | null)[] | null | undefined>; datetimeArray: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<(string | null)[] | null | undefined>; json: <T = Record<string, unknown>>(columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<T | null | undefined>; uuid: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<string | null | undefined>; passthrough: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<unknown>; };
```

Defined in: [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts)

Column decorator for defining model properties.

**A column declares its own type with a family** — the family decides both the TypeScript type the
model declares and the value `find()` gives back, on every toolchain and under either decorator
protocol. Nothing is inferred from the TypeScript type annotation.

```typescript
@column.bigint({ primaryKey: true, autoIncrement: true }) id?: bigint;
@column.text() name?: string;                // TEXT / VARCHAR / CHAR / ENUM — no cast needed
@column.text('custom_name') prop?: string;   // custom column name
@column.decimal() price?: string;           // NUMERIC / DECIMAL — exact decimal string
@column.boolean() is_active?: boolean;
@column.datetime() created_at?: string;      // TZ-attached string, NOT a JS Date
@column.date() birth_date?: string;          // 'YYYY-MM-DD'
@column.bigint() author_id?: bigint;          // INTEGER / BIGINT — a JS bigint
@column.float() score?: number;               // REAL / FLOAT / DOUBLE
@column.uuid() ext_id?: string;
@column.stringArray() tags?: string[];
@column.intArray() scores?: number[];
@column.json<MyType>() data?: MyType;
@column.date() birth_date?: string;              // 'YYYY-MM-DD' — not a datetime
@column.passthrough() payload?: unknown;         // BYTEA / BLOB — no cast exists
```

Every family takes what the removed bare `@column()` took: a column name, or [`ColumnOptions`](interfaces/ColumnOptions.md).
The bare form inferred the type from `emitDecoratorMetadata`, which esbuild (tsx / vite / vitest)
never emits and TC39 standard decorators do not have, so it silently produced untyped reads; it now
reports the migration instead (see `requireColumnFamily`).

##### Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="text"></a> `text` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<string \| null \| undefined>` | Text type (TEXT / VARCHAR / CHAR / ENUM / citext) — the driver value is already a string, so no cast is applied. The family still DECLARES the column so the typed read types it as `TEXT`. | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="decimal"></a> `decimal` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<string \| null \| undefined>` | Exact decimal type (NUMERIC / DECIMAL) — read back as its exact decimal STRING (a JS number rounds past 2^53). The family states the column is `numeric`, so a write binds the string as a numeric — a batch write (`createMany` / `updateMany`) included. | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="boolean"></a> `boolean` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<boolean \| null \| undefined>` | Boolean type conversion Converts 't'/'f', 'true'/'false', 1/0 to boolean Preserves null for nullable columns, undefined stays undefined | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="float"></a> `float` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<number \| null \| undefined>` | Floating-point type (REAL / FLOAT / DOUBLE) — a JS `number`. An integer column is `bigint`, an exact NUMERIC / DECIMAL one `decimal`. | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="number"></a> `number` | `(_columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) => never` | `@column.number()` — REMOVED: it did not say whether the column holds integers. | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="bigint"></a> `bigint` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<bigint \| null \| undefined>` | BigInt type conversion Preserves null for nullable columns, undefined stays undefined | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="datetime"></a> `datetime` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<string \| null \| undefined>` | DateTime type conversion (timestamp, timestamptz) Preserves null for nullable columns, undefined stays undefined<br><br>Timezone handling: - PostgreSQL: Serializes to ISO 8601 UTC string with 'Z' suffix for explicit timezone - MySQL/SQLite: Passes Date object to driver (driver-dependent timezone handling) | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="date"></a> `date` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<string \| null \| undefined>` | Date type conversion — returns YYYY-MM-DD string. Preserves null for nullable columns, undefined stays undefined.<br><br>DB values (Date object or string) are normalized to 'YYYY-MM-DD' string. On write, string values are passed through; Date objects are formatted as 'YYYY-MM-DD'. | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="stringarray"></a> `stringArray` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<string[] \| null \| undefined>` | String array type conversion (text[]) Preserves null for nullable columns, undefined stays undefined | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="intarray"></a> `intArray` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<number[] \| null \| undefined>` | Integer array type conversion (integer[]) Preserves null for nullable columns, undefined stays undefined | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="bigintarray"></a> `bigintArray` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<(bigint \| null)[] \| null \| undefined>` | 64-bit integer array type conversion (bigint[]): the elements are `bigint`s, exact past the safe integers, or null Preserves null for nullable columns, undefined stays undefined | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="numericarray"></a> `numericArray` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<(number \| null)[] \| null \| undefined>` | Numeric array type conversion (numeric[], allows null elements) Preserves null for nullable columns, undefined stays undefined | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="booleanarray"></a> `booleanArray` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<(boolean \| null)[] \| null \| undefined>` | Boolean array type conversion (boolean[]) Preserves null for nullable columns, undefined stays undefined | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="datetimearray"></a> `datetimeArray` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<(string \| null)[] \| null \| undefined>` | DateTime array type conversion (timestamp[]) Preserves null for nullable columns, undefined stays undefined | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="json"></a> `json` | `<T = Record<string, unknown>>(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<T \| null \| undefined>` | JSON/JSONB type conversion Preserves null for nullable columns, undefined stays undefined | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="uuid"></a> `uuid` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<string \| null \| undefined>` | UUID type with automatic casting for PostgreSQL. Automatically adds ::uuid cast to conditions and INSERT/UPDATE values. Preserves null for nullable columns, undefined stays undefined. | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="passthrough"></a> `passthrough` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<unknown>` | The driver's value, UNCAST — for a column whose type the library has no cast for (`BYTEA` / `BLOB` arrives as a driver Buffer, a vendor type as whatever the driver decodes). It states "this column is passed through", which is a DECLARATION; the removed bare `@column()` was the absence of one, and produced this same passthrough by accident for every unresolvable type. | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |

### Other

#### SKIP

```ts
const SKIP: typeof SKIP;
```

Defined in: [Column.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts)

Leaves a value out: a write leaves the column as it is (an insert takes the database default), and a
condition is dropped. An `undefined` value is skipped in a write too; in a condition it matches no row.
Use with conditional expressions to keep code as expressions instead of statements.

## Functions

### Decorators

- [hasMany](functions/hasMany.md)
- [belongsTo](functions/belongsTo.md)
- [hasOne](functions/hasOne.md)

### Middleware

- [createMiddleware](functions/createMiddleware.md)

### Other

- [isColumn](functions/isColumn.md)
- [initDBHandler](functions/initDBHandler.md)
- [getDBHandler](functions/getDBHandler.md)
- [closeAllPools](functions/closeAllPools.md)
- [getTransactionConnection](functions/getTransactionConnection.md)
- [dbNull](functions/dbNull.md)
- [dbNotNull](functions/dbNotNull.md)
- [dbTrue](functions/dbTrue.md)
- [dbFalse](functions/dbFalse.md)
- [dbNow](functions/dbNow.md)
- [dbIn](functions/dbIn.md)
- [dbDynamic](functions/dbDynamic.md)
- [dbRaw](functions/dbRaw.md)
- [dbImmediate](functions/dbImmediate.md)
- [dbCast](functions/dbCast.md)
- [dbUuid](functions/dbUuid.md)
- [dbCastIn](functions/dbCastIn.md)
- [dbUuidIn](functions/dbUuidIn.md)
- [parentRef](functions/parentRef.md)
- [sql](functions/sql.md)
- [castToDatetime](functions/castToDatetime.md)
- [castToJson](functions/castToJson.md)
- [formatLocalDate](functions/formatLocalDate.md)
- [formatUTCDate](functions/formatUTCDate.md)
- [isConnectionError](functions/isConnectionError.md)
- [model](functions/model.md)
- [getModelColumnNames](functions/getModelColumnNames.md)
- [createPostgresDriver](functions/createPostgresDriver.md)
- [createSqliteDriver](functions/createSqliteDriver.md)
- [generateBehaviors](functions/generateBehaviors.md)
- [lowerBehaviors](functions/lowerBehaviors.md)

<!--@embedoc:end-->
