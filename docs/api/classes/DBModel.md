[API](../README.md) / DBModel

# Abstract Class: DBModel

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Base class for all database models in litedbmodel.
Provides CRUD operations, relations, transactions, and middleware support.

DBModel is designed for explicit SQL control with type-safe operations:
- Condition tuples `[Column, value]` for compile-time validation
- Symbol-based columns for IDE refactoring support
- Transparent N+1 prevention via automatic batch loading
- Reader/writer separation for production deployments

## Constructors

### constructor

```ts
new DBModel(): DBModel;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="query"></a> `QUERY` (static) | `string \|`[`SqlFragment`](../interfaces/SqlFragment.md)`\|`[`SqlCondition`](../interfaces/SqlCondition.md)`\|`[`SqlTypedFragment`](../interfaces/SqlTypedFragment.md)`\| null` | SQL query for query-based models (view models, aggregations, etc.) When defined, the model uses this query as a CTE instead of TABLE_NAME. | [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts) |
| <a id="true"></a> `true` (static readonly) | [`DBBoolValue`](../classes/DBBoolValue.md) | Same as [`dbTrue`](../functions/dbTrue.md). | [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts) |
| <a id="false"></a> `false` (static readonly) | [`DBBoolValue`](../classes/DBBoolValue.md) | Same as [`dbFalse`](../functions/dbFalse.md). | [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts) |
| <a id="null"></a> `null` (static readonly) | [`DBNullValue`](../classes/DBNullValue.md) | Same as [`dbNull`](../functions/dbNull.md). | [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts) |
| <a id="notnull"></a> `notNull` (static readonly) | [`DBNotNullValue`](../classes/DBNotNullValue.md) | Same as [`dbNotNull`](../functions/dbNotNull.md). | [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts) |
| <a id="now"></a> `now` (static readonly) | [`DBImmediateValue`](../classes/DBImmediateValue.md) | Same as [`dbNow`](../functions/dbNow.md). | [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts) |

## Methods

### asModel()

```ts
static asModel<T extends typeof DBModel>(this: T): T & ColumnsOf<InstanceType<T>>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Returns the model class with type-safe column properties.
Use this instead of manual casting with `ColumnsOf`.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `T` |

#### Returns

`T & ColumnsOf<InstanceType<T>>`

***

### setConfig()

```ts
static setConfig(config: DBConfig, options?: DBConfigOptions): void;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Initialize DBModel with database config.
Call this once at application startup. A later call replaces the config and every option: an option it does
not give has its default, not the value of the earlier call.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `config` | [`DBConfig`](../interfaces/DBConfig.md) |
| `options?` | [`DBConfigOptions`](../interfaces/DBConfigOptions.md) |

#### Returns

`void`

***

### getLimitConfig()

```ts
static getLimitConfig(): LimitConfig;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Get current limit configuration.

#### Returns

[`LimitConfig`](../interfaces/LimitConfig.md)

***

### setLimitConfig()

```ts
static setLimitConfig(config: LimitConfig): void;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Update limit configuration.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `config` | [`LimitConfig`](../interfaces/LimitConfig.md) |

#### Returns

`void`

***

### getDBConfig()

```ts
static getDBConfig(): DBConfig | null;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Get database config

#### Returns

[`DBConfig`](../interfaces/DBConfig.md)`| null`

***

### getDriverType()

```ts
static getDriverType(): 'postgres' | 'mysql' | 'sqlite';
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Get the database driver type.
Returns 'postgres', 'mysql', or 'sqlite'.

#### Returns

`'postgres' | 'mysql' | 'sqlite'`

***

### inWriterContext()

```ts
static inWriterContext(): boolean;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Check if currently in a withWriter context.

#### Returns

`boolean`

***

### use()

```ts
static use(MiddlewareClass: MiddlewareClass): () => void;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Register a middleware class to intercept DBModel methods.

Each request gets its own middleware instance via AsyncLocalStorage.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `MiddlewareClass` | [`MiddlewareClass`](../README.md#middlewareclass) | Middleware class to register |

#### Returns

`() => void`

Function to unregister the middleware

***

### createMiddleware()

```ts
static createMiddleware<S extends object = Record<string, never>>(config: MiddlewareConfig<S>): CreatedMiddlewareClass<S>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Same as [`createMiddleware`](../functions/createMiddleware.md).

#### Type Parameters

| Type Parameter |
| ------ |
| `S extends object = Record<string, never>` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `config` | [`MiddlewareConfig`](../interfaces/MiddlewareConfig.md)`<S>` |

#### Returns

[`CreatedMiddlewareClass`](../interfaces/CreatedMiddlewareClass.md)`<S>`

***

### removeMiddleware()

```ts
static removeMiddleware(MiddlewareClass: MiddlewareClass): boolean;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Remove a middleware class

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `MiddlewareClass` | [`MiddlewareClass`](../README.md#middlewareclass) | Middleware class to remove |

#### Returns

`boolean`

true if middleware was found and removed

***

### clearMiddlewares()

```ts
static clearMiddlewares(): void;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Clear all middlewares (useful for testing)

#### Returns

`void`

***

### getMiddlewares()

```ts
static getMiddlewares(): readonly MiddlewareClass[];
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Get registered middleware classes

#### Returns

`readonly`[`MiddlewareClass`](../README.md#middlewareclass)`[]`

***

### buildSelectSQL()

```ts
static buildSelectSQL<T extends typeof DBModel>(this: T, conditions: ConditionObject, options?: SelectOptions, params?: unknown[]): { sql: string; params: unknown[] };
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Build SELECT SQL without executing.
Useful for constructing CTE/subquery SQL fragments.
Returns SQL with ? placeholders and params array.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `this` | `T` |  |
| `conditions` | [`ConditionObject`](../README.md#conditionobject) | WHERE conditions |
| `options?` | [`SelectOptions`](../interfaces/SelectOptions.md) | SELECT options (order, limit, select, etc.) **Default** `{}` |
| `params?` | `unknown[]` | Optional parameter array to append to (for joining with outer query) **Default** `[]` |

#### Returns

`{ sql: string; params: unknown[] }`

Object with sql and params

***

### inSubquery()

```ts
static inSubquery<T extends typeof DBModel, S, Q extends ReadonlyArray<readonly [Column<any, any>, unknown]>, K extends Column<any, S> = never>(this: T, keyPairs: KeyPair | CompositeKeyPairs, conditions?: SubqueryArg<S, Q, K>): readonly [string, DBSubquery];
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

IN subquery condition.
Creates a condition like: column IN (SELECT selectColumn FROM targetModel WHERE ...)
Supports composite keys using key pairs (same format as relation decorators).
Type-safe: first column in pair must belong to caller model, second to target model.

#### Type Parameters

| Type Parameter | Description |
| ------ | ------ |
| `T extends typeof DBModel` | Parent model class type (inferred from this) |
| `S` | Target model class type |
| `Q extends ReadonlyArray<readonly [Column<any, any>, unknown]>` |  |
| `K extends Column<any, S> = never` |  |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `this` | `T` |  |
| `keyPairs` | [`KeyPair`](../README.md#keypair)`\|`[`CompositeKeyPairs`](../README.md#compositekeypairs) | Key pairs: [[parentCol, targetCol], ...] or single pair [parentCol, targetCol] |
| `conditions?` | `SubqueryArg<S, Q, K>` | WHERE conditions for subquery (columns must belong to target model S) **Default** `[] as unknown as SubqueryArg<S, Q, K>` |

#### Returns

`readonly [string,`[`DBSubquery`](../classes/DBSubquery.md)`]`

Condition tuple for use in find() conditions

***

### notInSubquery()

```ts
static notInSubquery<T extends typeof DBModel, S, Q extends ReadonlyArray<readonly [Column<any, any>, unknown]>, K extends Column<any, S> = never>(this: T, keyPairs: KeyPair | CompositeKeyPairs, conditions?: SubqueryArg<S, Q, K>): readonly [string, DBSubquery];
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

NOT IN subquery condition.
Creates a condition like: table.column NOT IN (SELECT table.column FROM targetModel WHERE ...)
Supports composite keys using key pairs (same format as relation decorators).
Type-safe: first column in pair must belong to caller model, second to target model.

#### Type Parameters

| Type Parameter | Description |
| ------ | ------ |
| `T extends typeof DBModel` | Parent model class type (inferred from this) |
| `S` | Target model class type |
| `Q extends ReadonlyArray<readonly [Column<any, any>, unknown]>` |  |
| `K extends Column<any, S> = never` |  |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `this` | `T` |  |
| `keyPairs` | [`KeyPair`](../README.md#keypair)`\|`[`CompositeKeyPairs`](../README.md#compositekeypairs) | Key pairs: [[parentCol, targetCol], ...] or single pair [parentCol, targetCol] |
| `conditions?` | `SubqueryArg<S, Q, K>` | WHERE conditions for subquery (columns must belong to target model S) **Default** `[] as unknown as SubqueryArg<S, Q, K>` |

#### Returns

`readonly [string,`[`DBSubquery`](../classes/DBSubquery.md)`]`

Condition tuple for use in find() conditions

***

### exists()

```ts
static exists<S, Q extends ReadonlyArray<readonly [Column<any, any>, unknown]>, K extends Column<any, S> = never>(conditions: SubqueryArg<S, Q, K>): readonly [string, DBExists];
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

EXISTS subquery condition.
Creates a condition like: EXISTS (SELECT 1 FROM targetModel WHERE table.column = ...)
Uses table.column format for unambiguous references.
Type-safe: conditions columns must belong to the same target model.

#### Type Parameters

| Type Parameter | Description |
| ------ | ------ |
| `S` | Target model instance type |
| `Q extends ReadonlyArray<readonly [Column<any, any>, unknown]>` |  |
| `K extends Column<any, S> = never` |  |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `conditions` | `SubqueryArg<S, Q, K>` | WHERE conditions for subquery (columns determine target table) |

#### Returns

`readonly [string,`[`DBExists`](../classes/DBExists.md)`]`

Condition tuple for use in find() conditions

***

### notExists()

```ts
static notExists<S, Q extends ReadonlyArray<readonly [Column<any, any>, unknown]>, K extends Column<any, S> = never>(conditions: SubqueryArg<S, Q, K>): readonly [string, DBExists];
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

NOT EXISTS subquery condition.
Creates a condition like: NOT EXISTS (SELECT 1 FROM targetModel WHERE table.column = ...)
Uses table.column format for unambiguous references.
Type-safe: conditions columns must belong to the same target model.

#### Type Parameters

| Type Parameter | Description |
| ------ | ------ |
| `S` | Target model instance type |
| `Q extends ReadonlyArray<readonly [Column<any, any>, unknown]>` |  |
| `K extends Column<any, S> = never` |  |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `conditions` | `SubqueryArg<S, Q, K>` | WHERE conditions for subquery (columns determine target table) |

#### Returns

`readonly [string,`[`DBExists`](../classes/DBExists.md)`]`

Condition tuple for use in find() conditions

***

### getTableName()

```ts
static getTableName(): string;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Get table name for SELECT queries.
For query-based models, returns the CTE alias (TABLE_NAME).

#### Returns

`string`

***

### isQueryBased()

```ts
static isQueryBased(): boolean;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Check if this model is query-based (uses QUERY instead of TABLE_NAME)

#### Returns

`boolean`

***

### withQuery()

```ts
static withQuery<T extends typeof DBModel>(this: T, queryConfig: { sql: string; params?: unknown[] } | SqlFragment | SqlCondition | SqlTypedFragment): T;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Create a new model class bound to specific query parameters.
Used for parameterized query-based models.
Accepts either `{ sql, params }` object or a `SqlFragment` from `sql` tagged template.

Name the model (`@model('...')`) differently from every table the query reads: the query becomes a
common table expression of that name, and SQLite rejects a name that reads itself as a circular reference.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `this` | `T` |  |
| `queryConfig` | `{ sql: string; params?: unknown[] } \|`[`SqlFragment`](../interfaces/SqlFragment.md)`\|`[`SqlCondition`](../interfaces/SqlCondition.md)`\|`[`SqlTypedFragment`](../interfaces/SqlTypedFragment.md) | Query configuration with sql and params, or SqlFragment |

#### Returns

`T`

A new model class with bound parameters

***

### getUpdateTableName()

```ts
static getUpdateTableName(): string;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Get table name for UPDATE/DELETE queries.
Query-based models cannot be updated/deleted directly.

#### Returns

`string`

***

### clearRelationCache()

```ts
clearRelationCache(): void;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Clear the relation cache for this instance.
Also clears the context cache to force reload from DB.

#### Returns

`void`

***

### getPkey()

```ts
getPkey(): Record<string, unknown> | null;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Get primary key as object

#### Returns

`Record<string, unknown> | null`

Object with primary key column names and values, or null if not set

***

### setPkey()

```ts
setPkey(key: unknown): void;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Set primary key value

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `key` | `unknown` | Single value for single-column PK, or object for composite PK |

#### Returns

`void`

***

### getPkeyString()

```ts
getPkeyString(): string;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Get primary key as string (for logging, caching, etc.)

#### Returns

`string`

***

### getSingleColId()

```ts
getSingleColId(): unknown;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Get single-column ID value

#### Returns

`unknown`

ID value or undefined

***

### clone()

```ts
clone<T extends DBModel>(this: T): T;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Create a shallow copy of the model instance

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `T` |

#### Returns

`T`

***

### assign()

```ts
assign(source: Partial<this>): this;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Copy properties from another object

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `source` | `Partial<this>` |

#### Returns

`this`

***

### toObject()

```ts
toObject(): Record<string, unknown>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Convert to plain object

#### Returns

`Record<string, unknown>`

***

### toJSON()

```ts
toJSON(): Record<string, unknown>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Convert to JSON-serializable object

#### Returns

`Record<string, unknown>`

***

### fromObject()

```ts
static fromObject<T extends DBModel>(this: new () => T, obj: Record<string, unknown>): T;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Create an instance from a plain object

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `new () => T` |
| `obj` | `Record<string, unknown>` |

#### Returns

`T`

***

### fromObjects()

```ts
static fromObjects<T extends DBModel>(this: new () => T, objs: Record<string, unknown>[]): T[];
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Create multiple instances from an array of plain objects

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `new () => T` |
| `objs` | `Record<string, unknown>[]` |

#### Returns

`T[]`

***

### columnList()

```ts
static columnList<T extends DBModel>(records: T[], columnName: string): unknown[];
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Get column values from an array of model instances

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `records` | `T[]` |
| `columnName` | `string` |

#### Returns

`unknown[]`

***

### hashByProperty()

```ts
static hashByProperty<T extends DBModel>(records: T[], propertyKey: string): Record<string, T>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Create a hash map by property value

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `records` | `T[]` |
| `propertyKey` | `string` |

#### Returns

`Record<string, T>`

***

### groupByProperty()

```ts
static groupByProperty<T extends DBModel>(records: T[], propertyKey: string): Record<string, T[]>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Group records by property value

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `records` | `T[]` |
| `propertyKey` | `string` |

#### Returns

`Record<string, T[]>`

***

### idList()

```ts
static idList<T extends DBModel>(records: T[], column?: string): unknown[];
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Get ID list from records

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `records` | `T[]` |
| `column?` | `string` |

#### Returns

`unknown[]`

***

### makeLikeString()

```ts
static makeLikeString(src: string, front?: boolean, back?: boolean): string;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Generate LIKE pattern string

On SQLite the condition must name the escape character: [sql`${User.name} LIKE ? ESCAPE '\\'`, pattern]

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `src` | `string` |  |
| `front?` | `boolean` | **Default** `true` |
| `back?` | `boolean` | **Default** `true` |

#### Returns

`string`

***

### or()

```ts
static or<T extends typeof DBModel, G extends readonly (CondsOf<T> | CondObject)[], K extends Column<any, InstanceType<T>> = never>(this: T, ...condGroups: (((G & CheckedGroups<G>) | KeyedList<K>[]) & ConditionsOfModel<T>) | CondsOf<typeof DBModel>[]): OrCondOf<T>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Create a type-safe OR condition for this model.
All columns in the conditions must belong to this model.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |
| `G extends readonly (CondsOf<T> \| CondObject)[]` |
| `K extends Column<any, InstanceType<T>> = never` |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `this` | `T` |  |
| `...condGroups` | `(((G & CheckedGroups<G>) \| KeyedList<K>[]) & ConditionsOfModel<T>) \|`[`CondsOf`](../README.md#condsof)`<typeof DBModel>[]` | Arrays of conditions to OR together |

#### Returns

`OrCondOf<T>`

OR condition that can be used in find(), findOne(), etc.

***

### find()

```ts
static find<T extends typeof DBModel, C extends CondsOf<T> = CondsOf<T>, O extends CondsByColumn = never, K extends Column<any, InstanceType<T>> = never>(this: T, conditions: CondsArg<C, O, K, T>, options?: SelectOptions): Promise<InstanceType<T>[]>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Find all records using type-safe condition tuples.
All columns in conditions must belong to this model.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |
| `C extends CondsOf<T> = CondsOf<T>` |
| `O extends CondsByColumn = never` |
| `K extends Column<any, InstanceType<T>> = never` |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `this` | `T` |  |
| `conditions` | `CondsArg<C, O, K, T>` | Array of condition tuples |
| `options?` | [`SelectOptions`](../interfaces/SelectOptions.md) | Query options (order, limit, offset, etc.) |

#### Returns

`Promise<InstanceType<T>[]>`

Array of model instances

***

### findOne()

```ts
static findOne<T extends typeof DBModel, C extends CondsOf<T> = CondsOf<T>, O extends CondsByColumn = never, K extends Column<any, InstanceType<T>> = never>(this: T, conditions: CondsArg<C, O, K, T>, options?: SelectOptions): Promise<InstanceType<T> | null>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Find first record using type-safe condition tuples.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |
| `C extends CondsOf<T> = CondsOf<T>` |
| `O extends CondsByColumn = never` |
| `K extends Column<any, InstanceType<T>> = never` |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `this` | `T` |  |
| `conditions` | `CondsArg<C, O, K, T>` | Array of condition tuples |
| `options?` | [`SelectOptions`](../interfaces/SelectOptions.md) | Query options |

#### Returns

`Promise<InstanceType<T> | null>`

Model instance or null

***

### findById()

```ts
static findById<T extends typeof DBModel>(this: T, pkeyResult: Pick<PkeyResult, 'values'>, options?: SelectOptions): Promise<InstanceType<T>[]>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Find records by primary key using PkeyResult format.
Efficiently fetches multiple records by their primary keys.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `this` | `T` |  |
| `pkeyResult` | `Pick<`[`PkeyResult`](../interfaces/PkeyResult.md)`, 'values'>` | Object with `values` property containing 2D array of PK values |
| `options?` | [`SelectOptions`](../interfaces/SelectOptions.md) | The options of `find`. The order, the grouping and the `findHardLimit` of the model are not added |

#### Returns

`Promise<InstanceType<T>[]>`

Array of model instances (empty array if no matches)

***

### count()

```ts
static count<T extends typeof DBModel, C extends CondsOf<T> = CondsOf<T>, O extends CondsByColumn = never, K extends Column<any, InstanceType<T>> = never>(this: T, conditions: CondsArg<C, O, K, T>): Promise<number>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Count records using type-safe condition tuples.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |
| `C extends CondsOf<T> = CondsOf<T>` |
| `O extends CondsByColumn = never` |
| `K extends Column<any, InstanceType<T>> = never` |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `this` | `T` |  |
| `conditions` | `CondsArg<C, O, K, T>` | Array of condition tuples |

#### Returns

`Promise<number>`

Count

***

### create()

```ts
static create<T extends typeof DBModel, P extends readonly (readonly [Column<any, any>, any])[]>(this: T, pairs: P & CVs<P>, options: InsertOptions<InstanceType<T>> & { returning: true }): Promise<PkeyResult>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Create a new record using type-safe column-value tuples.
Value types are validated at compile time.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |
| `P extends readonly (readonly [Column<any, any>, any])[]` |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `this` | `T` |  |
| `pairs` | `P & CVs<P>` | Array of [Column, value] tuples |
| `options` | [`InsertOptions`](../interfaces/InsertOptions.md)`<InstanceType<T>> & { returning: true }` | Insert options (returning: true to get PkeyResult) |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`>`

null by default, or PkeyResult if returning: true

***

```ts
static create<T extends typeof DBModel, P extends readonly (readonly [Column<any, any>, any])[]>(this: T, pairs: P & CVs<P>, options?: InsertOptions<InstanceType<T>>): Promise<PkeyResult | null>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Create a new record using type-safe column-value tuples.
Value types are validated at compile time.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |
| `P extends readonly (readonly [Column<any, any>, any])[]` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `T` |
| `pairs` | `P & CVs<P>` |
| `options?` | [`InsertOptions`](../interfaces/InsertOptions.md)`<InstanceType<T>>` |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`| null>`

***

### createMany()

```ts
static createMany<T extends typeof DBModel, R extends readonly (readonly (readonly [Column<any, any>, any])[])[], K extends Column<any, any> = never>(this: T, pairsArray: (R & CVRows<R>) | KeyedRows<K>, options: InsertOptions<InstanceType<T>> & { returning: true }): Promise<PkeyResult>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Create multiple records using type-safe column-value tuples.

The rows are not split into batches: split a very large list yourself.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |
| `R extends readonly (readonly (readonly [Column<any, any>, any])[])[]` |
| `K extends Column<any, any> = never` |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `this` | `T` |  |
| `pairsArray` | `(R & CVRows<R>) \| KeyedRows<K>` | Array of tuple arrays |
| `options` | [`InsertOptions`](../interfaces/InsertOptions.md)`<InstanceType<T>> & { returning: true }` | Insert options (returning: true to get PkeyResult) |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`>`

null by default, or PkeyResult if returning: true

***

```ts
static createMany<T extends typeof DBModel, R extends readonly (readonly (readonly [Column<any, any>, any])[])[], K extends Column<any, any> = never>(this: T, pairsArray: (R & CVRows<R>) | KeyedRows<K>, options?: InsertOptions<InstanceType<T>>): Promise<PkeyResult | null>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Create multiple records using type-safe column-value tuples.

The rows are not split into batches: split a very large list yourself.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |
| `R extends readonly (readonly (readonly [Column<any, any>, any])[])[]` |
| `K extends Column<any, any> = never` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `T` |
| `pairsArray` | `(R & CVRows<R>) \| KeyedRows<K>` |
| `options?` | [`InsertOptions`](../interfaces/InsertOptions.md)`<InstanceType<T>>` |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`| null>`

***

### update()

```ts
static update<T extends typeof DBModel, V extends readonly (readonly [Column<any, any>, any])[], C extends CondsOf<T> = CondsOf<T>, O extends CondsByColumn = never, K extends Column<any, InstanceType<T>> = never>(this: T, conditions: CondsArg<C, O, K, T>, values: V & CVs<V>, options: UpdateOptions & { returning: true }): Promise<PkeyResult>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Update records using type-safe column-value tuples.
Value types are validated at compile time.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |
| `V extends readonly (readonly [Column<any, any>, any])[]` |
| `C extends CondsOf<T> = CondsOf<T>` |
| `O extends CondsByColumn = never` |
| `K extends Column<any, InstanceType<T>> = never` |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `this` | `T` |  |
| `conditions` | `CondsArg<C, O, K, T>` | Array of condition tuples for WHERE clause |
| `values` | `V & CVs<V>` | Array of [Column, value] tuples for SET clause |
| `options` | [`UpdateOptions`](../interfaces/UpdateOptions.md)`& { returning: true }` | Update options (returning: true to get PkeyResult) |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`>`

null by default, or PkeyResult if returning: true

***

```ts
static update<T extends typeof DBModel, V extends readonly (readonly [Column<any, any>, any])[], C extends CondsOf<T> = CondsOf<T>, O extends CondsByColumn = never, K extends Column<any, InstanceType<T>> = never>(this: T, conditions: CondsArg<C, O, K, T>, values: V & CVs<V>, options?: UpdateOptions): Promise<PkeyResult | null>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Update records using type-safe column-value tuples.
Value types are validated at compile time.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |
| `V extends readonly (readonly [Column<any, any>, any])[]` |
| `C extends CondsOf<T> = CondsOf<T>` |
| `O extends CondsByColumn = never` |
| `K extends Column<any, InstanceType<T>> = never` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `T` |
| `conditions` | `CondsArg<C, O, K, T>` |
| `values` | `V & CVs<V>` |
| `options?` | [`UpdateOptions`](../interfaces/UpdateOptions.md) |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`| null>`

***

### delete()

```ts
static delete<T extends typeof DBModel, C extends CondsOf<T> = CondsOf<T>, O extends CondsByColumn = never, K extends Column<any, InstanceType<T>> = never>(this: T, conditions: CondsArg<C, O, K, T>, options: DeleteOptions & { returning: true }): Promise<PkeyResult>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Delete records matching conditions

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |
| `C extends CondsOf<T> = CondsOf<T>` |
| `O extends CondsByColumn = never` |
| `K extends Column<any, InstanceType<T>> = never` |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `this` | `T` |  |
| `conditions` | `CondsArg<C, O, K, T>` | Filter conditions |
| `options` | [`DeleteOptions`](../interfaces/DeleteOptions.md)`& { returning: true }` | Delete options (returning: true to get PkeyResult) |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`>`

null by default, or PkeyResult if returning: true

***

```ts
static delete<T extends typeof DBModel, C extends CondsOf<T> = CondsOf<T>, O extends CondsByColumn = never, K extends Column<any, InstanceType<T>> = never>(this: T, conditions: CondsArg<C, O, K, T>, options?: DeleteOptions): Promise<PkeyResult | null>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Delete records matching conditions

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |
| `C extends CondsOf<T> = CondsOf<T>` |
| `O extends CondsByColumn = never` |
| `K extends Column<any, InstanceType<T>> = never` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `T` |
| `conditions` | `CondsArg<C, O, K, T>` |
| `options?` | [`DeleteOptions`](../interfaces/DeleteOptions.md) |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`| null>`

***

### updateMany()

```ts
static updateMany<T extends typeof DBModel, R extends readonly (readonly (readonly [Column<any, any>, any])[])[], K extends Column<any, any> = never>(this: T, rows: (R & CVRows<R>) | KeyedRows<K>, options: UpdateManyOptions & { returning: true }): Promise<PkeyResult>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Update multiple records with different values per row.
Uses efficient bulk update strategies (UNNEST for PostgreSQL, VALUES for MySQL/SQLite).

`keyColumns` must identify each row (the primary key or a unique constraint) and every row must give them;
the other columns are set. The rows are not split into batches: split a very large list yourself.
Do not give the same row twice in one call: which of its values is written is not determined.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |
| `R extends readonly (readonly (readonly [Column<any, any>, any])[])[]` |
| `K extends Column<any, any> = never` |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `this` | `T` |  |
| `rows` | `(R & CVRows<R>) \| KeyedRows<K>` | Array of [Column, value][] tuples, each representing one row's values |
| `options` | [`UpdateManyOptions`](../interfaces/UpdateManyOptions.md)`& { returning: true }` | Options including keyColumns to identify rows |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`>`

null by default, or PkeyResult if returning: true

***

```ts
static updateMany<T extends typeof DBModel, R extends readonly (readonly (readonly [Column<any, any>, any])[])[], K extends Column<any, any> = never>(this: T, rows: (R & CVRows<R>) | KeyedRows<K>, options: UpdateManyOptions): Promise<PkeyResult | null>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Update multiple records with different values per row.
Uses efficient bulk update strategies (UNNEST for PostgreSQL, VALUES for MySQL/SQLite).

`keyColumns` must identify each row (the primary key or a unique constraint) and every row must give them;
the other columns are set. The rows are not split into batches: split a very large list yourself.
Do not give the same row twice in one call: which of its values is written is not determined.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |
| `R extends readonly (readonly (readonly [Column<any, any>, any])[])[]` |
| `K extends Column<any, any> = never` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `T` |
| `rows` | `(R & CVRows<R>) \| KeyedRows<K>` |
| `options` | [`UpdateManyOptions`](../interfaces/UpdateManyOptions.md) |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`| null>`

***

### execute()

```ts
static execute(sql: string, params?: unknown[]): Promise<ExecuteResult>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Execute raw SQL query.
Accepts either a SQL string with params, or a `SqlFragment` from `sql` tagged template.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `string` | SQL query string or SqlFragment |
| `params?` | `unknown[]` | Query parameters (ignored when SqlFragment is passed) |

#### Returns

`Promise<`[`ExecuteResult`](../interfaces/ExecuteResult.md)`>`

QueryResult with rows, rowCount

***

```ts
static execute(fragment: SqlFragment | SqlCondition | SqlTypedFragment): Promise<ExecuteResult>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Execute raw SQL query.
Accepts either a SQL string with params, or a `SqlFragment` from `sql` tagged template.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `fragment` | [`SqlFragment`](../interfaces/SqlFragment.md)`\|`[`SqlCondition`](../interfaces/SqlCondition.md)`\|`[`SqlTypedFragment`](../interfaces/SqlTypedFragment.md) |

#### Returns

`Promise<`[`ExecuteResult`](../interfaces/ExecuteResult.md)`>`

***

### query()

```ts
static query<T extends typeof DBModel>(this: T, sql: string, params?: unknown[]): Promise<InstanceType<T>[]>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Execute raw SQL and return model instances.
The SQL should return columns matching the model's properties.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `this` | `T` |  |
| `sql` | `string` | SQL query |
| `params?` | `unknown[]` | Query parameters |

#### Returns

`Promise<InstanceType<T>[]>`

Model instances

***

### inTransaction()

```ts
static inTransaction(): boolean;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Check if currently in a transaction

#### Returns

`boolean`

***

### transaction()

```ts
static transaction<R>(func: () => Promise<R>, options?: TransactionOptions): Promise<R>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Execute a function within a transaction
All model operations inside the callback will use the same database connection.
Supports automatic retry on deadlock/serialization errors.

A `transaction()` inside a transaction of the same class joins it (there are no savepoints). SQLite has
one connection: overlapping transactions run one after the other and statements outside them wait, and
waiting longer than `DBConfig.timeout` (30 seconds by default) is an error.

#### Type Parameters

| Type Parameter |
| ------ |
| `R` |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `func` | `() => Promise<R>` | Function to execute within transaction |
| `options?` | [`TransactionOptions`](../interfaces/TransactionOptions.md) | Transaction options (retry settings) **Default** `{}` |

#### Returns

`Promise<R>`

Result of the function

***

### acquireConnection()

```ts
static acquireConnection(): Promise<DBConnection>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Acquire a writer connection (the one `transaction()` takes) and return it. Pass it as
`TransactionOptions.connection` to open transactions on it, so that connections can be taken in the
same order by every process. The caller releases it with `release()`, which is safe to call twice;
`release(error)` destroys the connection instead of returning it to the pool.

Inside a request scope it is the request's writer connection: its statements wait for the request's
statements ahead of them, and a transaction given it runs as a transaction given no connection — on
that same connection. `release()` does nothing (the connection is given back at the end of the
request). `release(error)` destroys the connection, after the request's statements ahead of it; the
request's later statements run on a connection taken anew. After the end of the request it is a
connection of its own, as described above. Outside any request scope it is an `SqlOutsideScopeError`.

#### Returns

`Promise<`[`DBConnection`](../interfaces/DBConnection.md)`>`

***

### getCurrentConnection()

```ts
static getCurrentConnection(): DBConnection | null;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Get current transaction connection
Use this to execute raw SQL queries within a transaction

#### Returns

[`DBConnection`](../interfaces/DBConnection.md)`| null`

Current DBConnection if in a transaction, null otherwise

***

### withWriter()

```ts
static withWriter<R>(func: () => Promise<R>): Promise<R>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Execute a function with explicit writer connection access.
Use this when you need to read from writer to avoid replication lag.
Write operations are NOT allowed in this context - use transaction() instead.

#### Type Parameters

| Type Parameter |
| ------ |
| `R` |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `func` | `() => Promise<R>` | Function to execute with writer connection |

#### Returns

`Promise<R>`

Result of the function

***

### createDBBase()

```ts
static createDBBase(config: DBConfig, options?: DBConfigOptions): typeof DBModel;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Create an independent database base class.
Use this to connect to multiple databases with isolated configurations.
The connections, limits and writer settings are the class's own; middlewares are shared by every class.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `config` | [`DBConfig`](../interfaces/DBConfig.md) | Database configuration |
| `options?` | [`DBConfigOptions`](../interfaces/DBConfigOptions.md) | Configuration options (writerConfig, limits, etc.) |

#### Returns

`typeof DBModel`

A new DBModel subclass with its own connection pool

***

### reload()

```ts
reload(forUpdate?: boolean): Promise<this | null>;
```

Defined in: [DBModel.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBModel.ts)

Reload this instance from the database

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `forUpdate?` | `boolean` | If true, lock the row for update **Default** `false` |

#### Returns

`Promise<this | null>`

Reloaded instance or null if not found


<!--@embedoc:api_examples name="DBModel"-->
## Examples

### DBModel.create

```ts
const created = await User.create(
  [[User.name, 'John'], [User.email, 'john@example.com'], [User.age, 30n]],
  { returning: true },
);
// Upsert: update the name when the email is already there
await User.create(
  [[User.name, 'Johnny'], [User.email, 'john@example.com']],
  { onConflict: User.email, onConflictUpdate: [User.name] },
);
```

### DBModel.createMany

```ts
await User.createMany([
  [[User.name, 'Jane'], [User.email, 'jane@example.com'], [User.age, 25n]],
  // A SKIP value leaves the column to the database default
  [[User.name, 'Bob'], [User.email, 'bob@example.com'], [User.age, SKIP]],
]);
```

### DBModel.update

```ts
const age: bigint | undefined = undefined;
// `?? SKIP` writes the column only when there is a value
await User.update([[User.id, 1n]], [[User.name, 'A'], [User.age, age ?? SKIP]]);
```

### DBModel.updateMany

```ts
// Each row carries its key columns and the columns to change
await User.updateMany(
  [
    [[User.id, 2n], [User.age, 20n]],
    [[User.id, 3n], [User.age, 30n]],
  ],
  { keyColumns: [User.id] },
);
```

### DBModel.delete

```ts
const deleted = await User.delete([[User.id, 3n]], { returning: true });
```

### DBModel.find

```ts
const users = await User.find([[User.age, [20n, 40n]]], { order: User.age.desc(), limit: 10 });
```

### DBModel.find

```ts
// A SKIP condition is left out: every row
const everyone = await User.find([[User.name, name ?? SKIP]]);
```

### DBModel.findOne

```ts
const one = await User.findOne([[User.email, 'a@example.com']]);
```

### DBModel.findById

```ts
const [first] = await User.findById({ values: [[1n]] });
```

### DBModel.count

```ts
const adults = await User.count([[`${User.age} >= ?`, 18n]]);
```

### DBModel.transaction

```ts
// The writes commit together when the function returns; its value is returned
const total = await DBModel.transaction(async () => {
  await User.create([[User.name, 'a'], [User.email, 'a@example.com']]);
  await User.create([[User.name, 'b'], [User.email, 'b@example.com']]);
  return User.count([]);
});
```

### DBModel.transaction

```ts
// A function that throws rolls its writes back
const failure = await DBModel.transaction(async () => {
  await User.create([[User.name, 'x'], [User.email, 'x@example.com']]);
  throw new Error('undone');
}).catch((e: Error) => e.message);
```

### DBModel.createMany

```ts
// createMany and updateMany do not split a large list: split it yourself, inside one transaction
const CHUNK = 1000;
await DBModel.transaction(async () => {
  for (let i = 0; i < input.length; i += CHUNK) {
    await User.createMany(input.slice(i, i + CHUNK).map((r) => [[User.name, r.name], [User.email, r.email], [User.age, r.age]]));
  }
});
const users = await User.find([], { order: User.id.asc() });
await DBModel.transaction(async () => {
  for (let i = 0; i < users.length; i += CHUNK) {
    await User.updateMany(users.slice(i, i + CHUNK).map((u) => [[User.id, u.id!], [User.age, 2n]]), { keyColumns: User.id });
  }
});
```

### DBModel.createMiddleware

```ts
// One copy of `state` per request
const Tenant = createMiddleware({
  state: { tenantId: 0n },
  async find(model, next, conditions, options) {
    if (model.getTableName() !== 'docs') return next(conditions, options);
    return next([[Doc.tenant_id, this.tenantId], ...conditions], options);
  },
});
DBModel.use(Tenant);
```

### DBModel.createMiddleware

```ts
// At the request entry
Tenant.getCurrentContext().tenantId = 1n;
const docs = await Doc.find([]); // only the rows of tenant 1
```

### DBModel.transaction

```ts
// One copy of `state` per request
const StopAbortedCommit = createMiddleware({
  state: { signal: undefined as AbortSignal | undefined },
  async execute(next: NextExecute, sql: string, params?: unknown[]) {
    if (sql === 'COMMIT' && this.signal?.aborted) throw new Error('The request was aborted');
    return next(sql, params);
  },
});
const remove = DBModel.use(StopAbortedCommit);
```

```ts
import { DBModel, Middleware, model, column } from 'litedbmodel';

@model('users')
class UserModel extends DBModel {
  @column.bigint({ primaryKey: true }) id?: bigint;
  @column.text() name?: string;
}
const User = UserModel.asModel();

DBModel.setConfig({ driver: 'sqlite', database: ':memory:' });

async function main(): Promise<string[]> {
  return Middleware.run(async () => {
    // Writes run inside a transaction
    await DBModel.transaction(async () => {
      await User.create([[User.name, 'John']]);
      await User.create([[User.name, 'Alice']]);
    });
    const users = await User.find([[User.name, 'Alice']]);
    return users.map((u) => `${u.id}:${u.name}`);
  });
}
```

### DBModel.inSubquery

```ts
const buyers = await User.find([
  User.inSubquery([User.id, Order.user_id], [[Order.status, 'paid']]),
]);
const others = await User.find([
  User.notInSubquery([User.id, Order.user_id], [[Order.status, 'paid']]),
]);
```

### DBModel.exists

```ts
const withOrders = await User.find([
  User.exists([[Order.user_id, parentRef(User.id)]]),
]);
const withoutOrders = await User.find([
  User.notExists([[Order.user_id, parentRef(User.id)]]),
]);
```

### DBModel.query

```ts
const found = await User.query('SELECT * FROM users WHERE status = ?', ['pending']);
```

### DBModel.execute

```ts
const result = await DBModel.execute(sql`SELECT COUNT(*) AS n FROM ${User}`);
```

### DBModel.withQuery

```ts
// The query becomes the source the model reads from, under the model's table name
const Active = ActiveUser.withQuery(sql`SELECT ${User.id}, ${User.name} FROM ${User} WHERE ${User.status} = ${'active'}`);
const active = await Active.find([]);
```

### DBModel.find

```ts
// A view holds the query of an aggregate with no argument; the column types are those of the model
@model('user_order_counts')
class UserOrderCountModel extends DBModel {
  @column.bigint({ primaryKey: true }) user_id?: bigint;
  @column.bigint() order_count?: bigint;
}
const UserOrderCount = UserOrderCountModel.asModel();
```

### DBModel.withQuery

```ts
// A query with an argument is filtered inside the query
@model('status_totals')
class StatusTotalModel extends DBModel {
  @column.bigint({ primaryKey: true }) user_id?: bigint;
  @column.bigint() total?: bigint;
  @column.decimal() average?: string;

  static ofStatus(status: string) {
    return this.withQuery(sql`
      SELECT ${Order.user_id}, SUM(${Order.id}) AS total, AVG(${Order.id}) AS average
      FROM ${Order} WHERE ${Order.status} = ${status}
      GROUP BY ${Order.user_id}`);
  }
}
const StatusTotal = StatusTotalModel.asModel();
```

### DBModel.find

```ts
// CREATE VIEW user_order_counts AS SELECT user_id, COUNT(*) AS order_count FROM orders GROUP BY user_id
const busy = await UserOrderCount.find([[`${UserOrderCount.order_count} >= ?`, 1n]], { order: UserOrderCount.order_count.desc(), limit: 10 });
```

### DBModel.withQuery

```ts
const paid = await StatusTotal.ofStatus('paid').find([[`${StatusTotal.total} > ?`, 0n]]);
```

### DBModel.query

```ts
const rows = await User.query('SELECT u.* FROM users u JOIN orders o ON o.user_id = u.id WHERE o.status = ?', ['paid']);
```
<!--@embedoc:end-->
