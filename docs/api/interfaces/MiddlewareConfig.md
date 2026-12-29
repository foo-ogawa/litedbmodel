[API](../README.md) / MiddlewareConfig

# Interface: MiddlewareConfig\<S\>

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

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
| <a id="state"></a> `state?` | `S` | Initial state for each request context. A fresh copy is created for each request via structuredClone. Access via `this` in hook functions or `getCurrentContext()`. | [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts) |
| <a id="init"></a> `init?` | `(this: S) => void` | Called when a new context is created | [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts) |
| <a id="find"></a> `find?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S, model: T, next:`[`NextFind`](../README.md#nextfind)`<T>, conditions:`[`Conds`](../README.md#conds)`, options?:`[`SelectOptions`](../interfaces/SelectOptions.md)`) => Promise<InstanceType<T>[]>` | Intercept find() | [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts) |
| <a id="findone"></a> `findOne?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S, model: T, next:`[`NextFindOne`](../README.md#nextfindone)`<T>, conditions:`[`Conds`](../README.md#conds)`, options?:`[`SelectOptions`](../interfaces/SelectOptions.md)`) => Promise<InstanceType<T> \| null>` | Intercept findOne() | [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts) |
| <a id="findbyid"></a> `findById?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S, model: T, next:`[`NextFindById`](../README.md#nextfindbyid)`<T>, id: unknown \|`[`PkeyResult`](../interfaces/PkeyResult.md)`, options?:`[`SelectOptions`](../interfaces/SelectOptions.md)`) => Promise<InstanceType<T>[]>` | Intercept findById() | [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts) |
| <a id="count"></a> `count?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S, model: T, next:`[`NextCount`](../README.md#nextcount)`, conditions:`[`Conds`](../README.md#conds)`) => Promise<number>` | Intercept count() | [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts) |
| <a id="create"></a> `create?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S, model: T, next:`[`NextCreate`](../README.md#nextcreate)`, pairs: readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[], options?:`[`InsertOptions`](../interfaces/InsertOptions.md)`) => Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`\| null>` | Intercept create() | [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts) |
| <a id="createmany"></a> `createMany?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S, model: T, next:`[`NextCreateMany`](../README.md#nextcreatemany)`, pairsArray: readonly (readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[])[], options?:`[`InsertOptions`](../interfaces/InsertOptions.md)`) => Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`\| null>` | Intercept createMany() | [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts) |
| <a id="update"></a> `update?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S, model: T, next:`[`NextUpdate`](../README.md#nextupdate)`, conditions:`[`Conds`](../README.md#conds)`, values: readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[], options?:`[`UpdateOptions`](../interfaces/UpdateOptions.md)`) => Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`\| null>` | Intercept update() | [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts) |
| <a id="updatemany"></a> `updateMany?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S, model: T, next:`[`NextUpdateMany`](../README.md#nextupdatemany)`, records: readonly (readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[])[], options?:`[`UpdateManyOptions`](../interfaces/UpdateManyOptions.md)`) => Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`\| null>` | Intercept updateMany() | [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts) |
| <a id="delete"></a> `delete?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S, model: T, next:`[`NextDelete`](../README.md#nextdelete)`, conditions:`[`Conds`](../README.md#conds)`, options?:`[`DeleteOptions`](../interfaces/DeleteOptions.md)`) => Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`\| null>` | Intercept delete() | [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts) |
| <a id="execute"></a> `execute?` | `( this: S, next:`[`NextExecute`](../README.md#nextexecute)`, sql: string, params?: unknown[] ) => Promise<`[`ExecuteResult`](../interfaces/ExecuteResult.md)`>` | Intercept execute() - lowest level, catches ALL SQL queries | [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts) |
| <a id="query"></a> `query?` | `<T extends typeof`[`DBModel`](../classes/DBModel.md)`>( this: S, model: T, next:`[`NextQuery`](../README.md#nextquery)`<T>, sql: string, params?: unknown[] ) => Promise<InstanceType<T>[]>` | Intercept query() - catches raw SQL that returns model instances | [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts) |


<!--@embedoc:api_examples name="MiddlewareConfig"-->
<!-- no example -->
<!--@embedoc:end-->
