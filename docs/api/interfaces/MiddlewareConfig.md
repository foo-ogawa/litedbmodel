[API](../README.md) / MiddlewareConfig

# Interface: MiddlewareConfig\<S\>

Defined in: [Middleware.ts:341](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L341)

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
| <a id="state"></a> `state?` | `S` | Initial state for each request context. A fresh copy is created for each request via structuredClone. Access via `this` in hook functions or `getCurrentContext()`. | [Middleware.ts:347](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L347) |
| <a id="init"></a> `init?` | `(this: S) => void` | Called when a new context is created | [Middleware.ts:350](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L350) |
| <a id="find"></a> `find?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextFind<T>, conditions: Conds, options?:`[`SelectOptions`](../interfaces/SelectOptions.md)`) => Promise<InstanceType<T>[]>` | Intercept find() | [Middleware.ts:353](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L353) |
| <a id="findone"></a> `findOne?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextFindOne<T>, conditions: Conds, options?:`[`SelectOptions`](../interfaces/SelectOptions.md)`) => Promise<InstanceType<T> \| null>` | Intercept findOne() | [Middleware.ts:362](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L362) |
| <a id="findbyid"></a> `findById?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextFindById<T>, id: unknown \|`[`PkeyResult`](../interfaces/PkeyResult.md)`, options?:`[`SelectOptions`](../interfaces/SelectOptions.md)`) => Promise<InstanceType<T>[]>` | Intercept findById() | [Middleware.ts:371](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L371) |
| <a id="count"></a> `count?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextCount, conditions: Conds ) => Promise<number>` | Intercept count() | [Middleware.ts:380](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L380) |
| <a id="create"></a> `create?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextCreate, pairs: readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[], options?:`[`InsertOptions`](../interfaces/InsertOptions.md)`) => Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`\| null>` | Intercept create() | [Middleware.ts:388](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L388) |
| <a id="createmany"></a> `createMany?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextCreateMany, pairsArray: readonly (readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[])[], options?:`[`InsertOptions`](../interfaces/InsertOptions.md)`) => Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`\| null>` | Intercept createMany() | [Middleware.ts:397](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L397) |
| <a id="update"></a> `update?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextUpdate, conditions: Conds, values: readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[], options?:`[`UpdateOptions`](../interfaces/UpdateOptions.md)`) => Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`\| null>` | Intercept update() | [Middleware.ts:406](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L406) |
| <a id="updatemany"></a> `updateMany?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextUpdateMany, records: readonly (readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[])[], options?:`[`UpdateManyOptions`](../interfaces/UpdateManyOptions.md)`) => Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`\| null>` | Intercept updateMany() | [Middleware.ts:416](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L416) |
| <a id="delete"></a> `delete?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextDelete, conditions: Conds, options?:`[`DeleteOptions`](../interfaces/DeleteOptions.md)`) => Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`\| null>` | Intercept delete() | [Middleware.ts:425](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L425) |
| <a id="execute"></a> `execute?` | `( this: S, next: NextExecute,`[`sql`](../functions/sql.md)`: string, params?: unknown[] ) => Promise<ExecuteResult>` | Intercept execute() - lowest level, catches ALL SQL queries | [Middleware.ts:434](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L434) |
| <a id="query"></a> `query?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S,`[`model`](../functions/model.md)`: T, next: NextQuery<T>,`[`sql`](../functions/sql.md)`: string, params?: unknown[] ) => Promise<InstanceType<T>[]>` | Intercept query() - catches raw SQL that returns model instances | [Middleware.ts:442](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L442) |

