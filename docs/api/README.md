# litedbmodel API Reference

<!--@embedoc:package_version-->
**Version:** litedbmodel **2.4.0**
<!--@embedoc:end-->

The public API of the `litedbmodel` package, generated from the sources by `npm run docs`. For how to
use it, start with the [API Guide](../api-guide.md).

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
- [WriteInReadOnlyContextError](classes/WriteInReadOnlyContextError.md)

### Other

- [DBHandler](classes/DBHandler.md)
- [SqlRaw](classes/SqlRaw.md)
- [SqlRef](classes/SqlRef.md)

## Interfaces

### Decorators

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
- [MiddlewareConfig](interfaces/MiddlewareConfig.md)
- [CreatedMiddlewareClass](interfaces/CreatedMiddlewareClass.md)
- [SqlFragment](interfaces/SqlFragment.md)
- [SqlTypedFragment](interfaces/SqlTypedFragment.md)
- [SqlCondition](interfaces/SqlCondition.md)
- [ColumnOptions](interfaces/ColumnOptions.md)
- [SqlFailureInfo](interfaces/SqlFailureInfo.md)
- [Mysql2ConnectionOptions](interfaces/Mysql2ConnectionOptions.md)
- [DBConfig](interfaces/DBConfig.md)
- [SelectOptions](interfaces/SelectOptions.md)
- [InsertOptions](interfaces/InsertOptions.md)
- [UpdateOptions](interfaces/UpdateOptions.md)
- [DeleteOptions](interfaces/DeleteOptions.md)
- [UpdateManyOptions](interfaces/UpdateManyOptions.md)
- [TransactionOptions](interfaces/TransactionOptions.md)

## Type Aliases

### Column

#### WriteValue

```ts
type WriteValue<V> = V | (V extends string ? Date | bigint : never);
```

Defined in: [Column.ts:789](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts#L789)

What a column ACCEPTS on write, given the type it READS BACK.

A `@column.datetime()` / `.date()` / `.bigint()` column reads a string — the column's own textual
form, or a BIGINT's exact decimal — but the write path still takes the JS value that string stands
for: a `Date` goes through the driver's dialect-specific datetime serializer (MySQL wants a local
`YYYY-MM-DD HH:mm:ss`, PostgreSQL an ISO instant, and getting that right is the library's job, not
the caller's), and a `bigint` is written as its exact digits. TypeScript cannot tell those columns
from a plain text one — all of them read `string` — so the widening applies to every string column.

##### Type Parameters

| Type Parameter |
| ------ |
| `V` |

### Other

#### SkipType

```ts
type SkipType = typeof SKIP;
```

Defined in: [Column.ts:814](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts#L814)

***

#### MiddlewareClass

```ts
type MiddlewareClass = { getCurrentContext(): object };
```

Defined in: [Middleware.ts:310](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts#L310)

Type for middleware class (not instance) — what [`DBModel.use`](classes/DBModel.md#use) registers.

The requirement is exactly what the registry's ONE consumer uses: a registered class is only ever
constructed and asked for the current request's instance (`MWClass.getCurrentContext()`), whose hook
is then looked up BY NAME and invoked (`DBModel._applyMiddleware` — the lookup is already a cast,
because which hooks a middleware implements is its own choice).

Naming `typeof Middleware` here instead demanded the whole static side — `_storage` / `getStorage`
included — and a `getCurrentContext()` returning a full `Middleware`. The class produced by
[`createMiddleware`](functions/createMiddleware.md) advertises neither: its state is its own shape, and a state key may
deliberately SHADOW a hook of the same name (`state: { count: 0 }` vs. the `count` hook — at runtime
the assigned own property wins over the prototype method). So the DOCUMENTED pairing
(`DBModel.use(DBModel.createMiddleware(…))`, README) did not typecheck even though it is the
runtime-correct call, and every stateful middleware in the README was affected.

##### Methods

###### getCurrentContext()

```ts
getCurrentContext(): object;
```

Defined in: [Middleware.ts:310](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts#L310)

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
  | readonly boolean[]
  | readonly Date[]
  | { TABLE_NAME: string }
  | { getTableName(): string };
```

Defined in: [SqlFragment.ts:93](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts#L93)

Union of all types allowed as interpolated values in `sql` tagged templates.

## Variables

### Decorators

#### column

```ts
const column: ((_columnNameOrOptions?: string | ColumnOptions | undefined) => never) & { text: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<string | null | undefined>; decimal: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<string | null | undefined>; boolean: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<boolean | null | undefined>; number: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<number | null | undefined>; bigint: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<bigint | null | undefined>; datetime: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<string | null | undefined>; date: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<string | null | undefined>; stringArray: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<string[] | null | undefined>; intArray: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<number[] | null | undefined>; numericArray: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<(number | null)[] | null | undefined>; booleanArray: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<(boolean | null)[] | null | undefined>; datetimeArray: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<(string | null)[] | null | undefined>; json: <T = Record<string, unknown>>(columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<T | null | undefined>; uuid: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<string | null | undefined>; passthrough: (columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<unknown>; custom: <T>(castFn: (value: unknown) => T, serializeFn?: SerializeFn | undefined, columnNameOrOptions?: string | ColumnOptions | undefined) => ColumnDecorator<T | null | undefined>; };
```

Defined in: [decorators.ts:586](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L586)

Column decorator for defining model properties.

**A column declares its own type with a family** — the family decides both the TypeScript type the
model declares and the value `find()` gives back, on every toolchain and under either decorator
protocol. Nothing is inferred from the TypeScript type annotation.

```typescript
@column.number({ primaryKey: true, autoIncrement: true }) id?: number;
@column.text() name?: string;                // TEXT / VARCHAR / CHAR / ENUM — no cast needed
@column.text('custom_name') prop?: string;   // custom column name
@column.decimal() price?: string;           // NUMERIC / DECIMAL — exact decimal string
@column.boolean() is_active?: boolean;
@column.datetime() created_at?: string;      // TZ-attached string, NOT a JS Date
@column.date() birth_date?: string;          // 'YYYY-MM-DD'
@column.bigint() large_id?: bigint;           // bc `int` — a JS bigint
@column.uuid() ext_id?: string;
@column.stringArray() tags?: string[];
@column.intArray() scores?: number[];
@column.json<MyType>() data?: MyType;
@column.date() birth_date?: string;              // 'YYYY-MM-DD' — not a datetime
@column.passthrough() payload?: unknown;         // BYTEA / BLOB — no cast exists
@column.custom((v) => String(v).toUpperCase()) status?: string;
```

Every family takes what the removed bare `@column()` took: a column name, or [`ColumnOptions`](interfaces/ColumnOptions.md).
The bare form inferred the type from `emitDecoratorMetadata`, which esbuild (tsx / vite / vitest)
never emits and TC39 standard decorators do not have, so it silently produced untyped reads; it now
reports the migration instead (see `requireColumnFamily`).

##### Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="text"></a> `text` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<string \| null \| undefined>` | Text type (TEXT / VARCHAR / CHAR / ENUM / citext) — the driver value is already a string, so no cast is applied. The family still DECLARES the column so the typed read types it as `TEXT`.<br><br>**Column** .text() name?: string;<br><br>**Column** .text('user_name') name?: string;<br><br>**Examples** | [decorators.ts:600](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L600) |
| <a id="decimal"></a> `decimal` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<string \| null \| undefined>` | Exact decimal type (NUMERIC / DECIMAL) — read back as its exact decimal STRING (a JS number rounds past 2^53). The family states the column is `numeric`, so a write binds the string as a numeric — a batch write (`createMany` / `updateMany`) included.<br><br>**Column** .decimal() price?: string;<br><br>**Example** | [decorators.ts:614](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L614) |
| <a id="boolean"></a> `boolean` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<boolean \| null \| undefined>` | Boolean type conversion Converts 't'/'f', 'true'/'false', 1/0 to boolean Preserves null for nullable columns, undefined stays undefined<br><br>**Column** .boolean() is_active?: boolean;<br><br>**Example** | [decorators.ts:627](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L627) |
| <a id="number"></a> `number` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<number \| null \| undefined>` | Number type conversion (from string) Preserves null for nullable columns, undefined stays undefined<br><br>**Column** .number() amount?: number;<br><br>**Example** | [decorators.ts:643](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L643) |
| <a id="bigint"></a> `bigint` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<bigint \| null \| undefined>` | BigInt type conversion Preserves null for nullable columns, undefined stays undefined<br><br>**Column** .bigint() large_id?: bigint;   // bc `int` — a JS bigint, checked i64<br><br>**Example** | [decorators.ts:656](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L656) |
| <a id="datetime"></a> `datetime` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<string \| null \| undefined>` | DateTime type conversion (timestamp, timestamptz) Preserves null for nullable columns, undefined stays undefined<br><br>Timezone handling: - PostgreSQL: Serializes to ISO 8601 UTC string with 'Z' suffix for explicit timezone - MySQL/SQLite: Passes Date object to driver (driver-dependent timezone handling)<br><br>**Column** .datetime() created_at?: string;  // TZ-attached string, NOT a JS Date<br><br>**Example** | [decorators.ts:683](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L683) |
| <a id="date"></a> `date` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<string \| null \| undefined>` | Date type conversion — returns YYYY-MM-DD string. Preserves null for nullable columns, undefined stays undefined.<br><br>DB values (Date object or string) are normalized to 'YYYY-MM-DD' string. On write, string values are passed through; Date objects are formatted as 'YYYY-MM-DD'.<br><br>**Column** .date() birth_date?: string;      // 'YYYY-MM-DD'<br><br>**Example** | [decorators.ts:712](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L712) |
| <a id="stringarray"></a> `stringArray` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<string[] \| null \| undefined>` | String array type conversion (text[]) Preserves null for nullable columns, undefined stays undefined<br><br>**Column** .stringArray() tags?: string[];<br><br>**Example** | [decorators.ts:750](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L750) |
| <a id="intarray"></a> `intArray` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<number[] \| null \| undefined>` | Integer array type conversion (integer[]) Preserves null for nullable columns, undefined stays undefined<br><br>**Column** .intArray() scores?: number[];<br><br>**Example** | [decorators.ts:766](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L766) |
| <a id="numericarray"></a> `numericArray` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<(number \| null)[] \| null \| undefined>` | Numeric array type conversion (numeric[], allows null elements) Preserves null for nullable columns, undefined stays undefined<br><br>**Column** .numericArray() values?: (number \| null)[];<br><br>**Example** | [decorators.ts:782](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L782) |
| <a id="booleanarray"></a> `booleanArray` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<(boolean \| null)[] \| null \| undefined>` | Boolean array type conversion (boolean[]) Preserves null for nullable columns, undefined stays undefined<br><br>**Column** .booleanArray() flags?: (boolean \| null)[];<br><br>**Example** | [decorators.ts:798](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L798) |
| <a id="datetimearray"></a> `datetimeArray` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<(string \| null)[] \| null \| undefined>` | DateTime array type conversion (timestamp[]) Preserves null for nullable columns, undefined stays undefined<br><br>**Column** .datetimeArray() event_dates?: (string \| null)[];<br><br>**Example** | [decorators.ts:814](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L814) |
| <a id="json"></a> `json` | `<T = Record<string, unknown>>(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<T \| null \| undefined>` | JSON/JSONB type conversion Preserves null for nullable columns, undefined stays undefined<br><br>**Column** .json() metadata?: Record<string, unknown>;<br><br>**Column** .json<UserSettings>() settings?: UserSettings;<br><br>**Examples** | [decorators.ts:843](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L843) |
| <a id="uuid"></a> `uuid` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<string \| null \| undefined>` | UUID type with automatic casting for PostgreSQL. Automatically adds ::uuid cast to conditions and INSERT/UPDATE values. Preserves null for nullable columns, undefined stays undefined.<br><br>**Example** `@column.uuid() id?: string;` `@column.uuid({ primaryKey: true }) id?: string;` `// Conditions automatically cast to UUID:` `await User.find([[User.id, 'uuid-string']]);` `// → WHERE id = ?::uuid` `// IN clauses also cast:` `await User.find([[User.id, ['uuid1', 'uuid2']]]);` `// → WHERE id IN (?::uuid, ?::uuid)` | [decorators.ts:877](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L877) |
| <a id="passthrough"></a> `passthrough` | `(columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<unknown>` | The driver's value, UNCAST — for a column whose type the library has no cast for (`BYTEA` / `BLOB` arrives as a driver Buffer, a vendor type as whatever the driver decodes). It states "this column is passed through", which is a DECLARATION; the removed bare `@column()` was the absence of one, and produced this same passthrough by accident for every unresolvable type.<br><br>**Column** .passthrough() payload?: unknown;<br><br>**Example** | [decorators.ts:900](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L900) |
| <a id="custom"></a> `custom` | `<T>(castFn: (value: unknown) => T, serializeFn?: SerializeFn \| undefined, columnNameOrOptions?: string \|`[`ColumnOptions`](interfaces/ColumnOptions.md)`\| undefined) =>`[`ColumnDecorator`](interfaces/ColumnDecorator.md)`<T \| null \| undefined>` | Custom type conversion with user-provided function<br><br>**Column** .custom((v) => String(v).toUpperCase()) status?: string;<br><br>**Column** .custom((v) => v, (v) => JSON.stringify(v)) data?: MyType; // with serializer<br><br>**Examples** | [decorators.ts:908](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts#L908) |

### Other

#### SKIP

```ts
const SKIP: typeof SKIP;
```

Defined in: [Column.ts:813](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts#L813)

Sentinel value to skip a field in create/update operations. An `undefined` value skips it too.
Use with conditional expressions to keep code as expressions instead of statements.

##### Example

```typescript
// Instead of:
const updates = new Values<User>();
if (body.name !== undefined) updates.add(User.name, body.name);
if (body.email !== undefined) updates.add(User.email, body.email);

// You can write:
await User.update(conds, [
  [User.name, body.name ?? SKIP],
  [User.email, body.email ?? SKIP],
]);
```

## Functions

### Decorators

- [hasMany](functions/hasMany.md)
- [belongsTo](functions/belongsTo.md)
- [hasOne](functions/hasOne.md)

### Middleware

- [createMiddleware](functions/createMiddleware.md)

### Other

- [condsToRecord](functions/condsToRecord.md)
- [initDBHandler](functions/initDBHandler.md)
- [getDBHandler](functions/getDBHandler.md)
- [getDBConfig](functions/getDBConfig.md)
- [closeAllPools](functions/closeAllPools.md)
- [getTransactionContext](functions/getTransactionContext.md)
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
- [isSqlFragment](functions/isSqlFragment.md)
- [isSqlTypedFragment](functions/isSqlTypedFragment.md)
- [isSqlCondition](functions/isSqlCondition.md)
- [isAnySqlFragment](functions/isAnySqlFragment.md)
- [isSqlRaw](functions/isSqlRaw.md)
- [isSqlRef](functions/isSqlRef.md)
- [sql](functions/sql.md)
- [formatLocalDate](functions/formatLocalDate.md)
- [formatUTCDate](functions/formatUTCDate.md)
- [isConnectionError](functions/isConnectionError.md)
- [model](functions/model.md)
- [createPostgresDriver](functions/createPostgresDriver.md)
- [createSqliteDriver](functions/createSqliteDriver.md)
- [sqlFailureOf](functions/sqlFailureOf.md)

## References

### LazyLoadingDBModel

Renames and re-exports [DBModel](classes/DBModel.md)

<!--@embedoc:end-->
