[API](../README.md) / MiddlewareConfig

# Interface: MiddlewareConfig\<S\>

Defined in: [Middleware.ts:339](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L339)

Configuration object for createMiddleware.
All hook functions receive `this` bound to the state object.

Hook signature matches the Middleware class:
- Method-level hooks: `(model, next, ...args)`
- execute hook: `(next, sql, params)`

## Type Parameters

| Type Parameter | Description |
| ------ | ------ |
| `S extends object = Record<string, never>` | Type of the state object (defaults to empty object) |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="state"></a> `state?` | `S` | Initial state for each request context. A fresh copy is created for each request via structuredClone. Access via `this` in hook functions or `getCurrentContext()`. | [Middleware.ts:345](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L345) |
| <a id="init"></a> `init?` | `(this: S) => void` | Called when a new context is created | [Middleware.ts:348](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L348) |
| <a id="find"></a> `find?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextFind<T>, conditions: Conds, options?:`[`SelectOptions`](../interfaces/SelectOptions.md)`) => Promise<InstanceType<T>[]>` | Intercept find() | [Middleware.ts:351](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L351) |
| <a id="findone"></a> `findOne?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextFindOne<T>, conditions: Conds, options?:`[`SelectOptions`](../interfaces/SelectOptions.md)`) => Promise<InstanceType<T> \| null>` | Intercept findOne() | [Middleware.ts:360](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L360) |
| <a id="findbyid"></a> `findById?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextFindById<T>, id: unknown \|`[`PkeyResult`](../interfaces/PkeyResult.md)`, options?:`[`SelectOptions`](../interfaces/SelectOptions.md)`) => Promise<InstanceType<T>[]>` | Intercept findById() | [Middleware.ts:369](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L369) |
| <a id="count"></a> `count?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextCount, conditions: Conds ) => Promise<number>` | Intercept count() | [Middleware.ts:378](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L378) |
| <a id="create"></a> `create?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextCreate, pairs: readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[], options?:`[`InsertOptions`](../interfaces/InsertOptions.md)`) => Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`\| null>` | Intercept create() | [Middleware.ts:386](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L386) |
| <a id="createmany"></a> `createMany?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextCreateMany, pairsArray: readonly (readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[])[], options?:`[`InsertOptions`](../interfaces/InsertOptions.md)`) => Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`\| null>` | Intercept createMany() | [Middleware.ts:395](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L395) |
| <a id="update"></a> `update?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextUpdate, conditions: Conds, values: readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[], options?:`[`UpdateOptions`](../interfaces/UpdateOptions.md)`) => Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`\| null>` | Intercept update() | [Middleware.ts:404](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L404) |
| <a id="updatemany"></a> `updateMany?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextUpdateMany, records: readonly (readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[])[], options?:`[`UpdateManyOptions`](../interfaces/UpdateManyOptions.md)`) => Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`\| null>` | Intercept updateMany() | [Middleware.ts:414](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L414) |
| <a id="delete"></a> `delete?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextDelete, conditions: Conds, options?:`[`DeleteOptions`](../interfaces/DeleteOptions.md)`) => Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`\| null>` | Intercept delete() | [Middleware.ts:423](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L423) |
| <a id="execute"></a> `execute?` | `( this: S, next: NextExecute,`[`sql`](../functions/sql.md)`: string, params?: unknown[] ) => Promise<ExecuteResult>` | Intercept execute() - lowest level, catches ALL SQL queries | [Middleware.ts:432](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L432) |
| <a id="query"></a> `query?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextQuery<T>,`[`sql`](../functions/sql.md)`: string, params?: unknown[] ) => Promise<InstanceType<T>[]>` | Intercept query() - catches raw SQL that returns model instances | [Middleware.ts:440](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L440) |

