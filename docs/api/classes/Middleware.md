[API](../README.md) / Middleware

# Abstract Class: Middleware

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Base class for middlewares.

Middlewares keep per-request instances in AsyncLocalStorage. A request is the scope opened by
[`Middleware.run`](../classes/Middleware.md#run) at the request entry; on first access within it, a new instance is created.

Middleware hooks are called in the following flow:
- Method-level: `find`, `findOne`, `findById`, `count`, `create`, `createMany`, `update`, `updateMany`, `delete`
- Instantiation-level: `query` — returns model instances from raw SQL
- SQL-level: `execute` — intercepts ALL SQL queries

## Methods

### getCurrentContext()

```ts
static getCurrentContext<T extends Middleware>(this: new () => T): T;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Get the current request's instance of this middleware. Inside a [`Middleware.run`](../classes/Middleware.md#run) scope the
instance is created on first access and shared by the rest of the scope; outside any scope each
call gets a new instance that lives only for that call.

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends Middleware` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `new () => T` |

#### Returns

`T`

***

### run()

```ts
static run<R>(fn: () => R, options?: { readonly inherit?: boolean }): R;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Run `fn` as one request. Call it at the request entry. Everything `fn` does (directly or through
DBModel operations, at any `await` depth) shares the request's state and no other request sees
it: the middleware instances and the request's connections,
so the state of a middleware built with `createMiddleware` is the request's own and is released with it. `Middleware.run` opens a new
request; `X.run` inside a request gives `X` a fresh instance and keeps the rest of the enclosing
request.

**Connections.** SQL runs only inside a request scope; outside one it is an `SqlOutsideScopeError`
(a `transaction()` / `withWriter()` called outside any scope is a request scope of its own, and so
is each HTTP request a Node HTTP server serves, until its response closes). The
request holds one connection per pool: taken at its first statement on that pool, used by every
later statement (transactions included, one statement at a time), and given back at the end of the
request. A pool the request does not use is never taken from. A `Middleware.run` inside a request
A request holds its connections to its end, so size every pool to at least the number of requests
handled at the same time.
that holds its connections uses them, and they are given back at the end of that enclosing request;
one started after the enclosing request ended has connections of its own. Which server a statement goes to is
decided as outside a request (a transaction, a write or DDL statement, and `withWriter` go to the
writer); once the request has used a database's writer, every later statement of the request on
that database uses the writer until the end of the request — it does not return to the reader. A
statement outside a transaction waits for the transaction on the same connection, at most as long as
for a connection from the pool. Statements still running after the end take a connection each, of
the writer's pool if the request used the writer.

**Middlewares.** `DBModel.use` registers a middleware for the whole process, also when it is called inside a request. With
`inherit: false` the request has none of them: those registered inside it are its own, `DBModel.removeMiddleware` and
`DBModel.clearMiddlewares` inside it take off its own, and a `Middleware.run` inside it has them too.

The end of the request:
- `fn` returns a Promise ⇒ when it settles, fulfilled or rejected; `run` then settles the same way;
- `fn` returns anything else (the `done` callback form) on a Node HTTP server ⇒ when the response
  closes (it ended, or the client went away);
- `fn` returns anything else outside an HTTP request ⇒ not known: SQL in the request is an
  `SqlOutsideScopeError` — return the work as a Promise instead.

#### Type Parameters

| Type Parameter |
| ------ |
| `R` |

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `fn` | `() => R` |  |
| `options?` | `{ readonly inherit?: boolean }` | **Default** `{}` |

#### Returns

`R`

***

### hasContext()

```ts
static hasContext(): boolean;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Check if the current request scope holds an instance of this middleware

#### Returns

`boolean`

***

### clearContext()

```ts
static clearContext(): void;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Drop this middleware's instance from the current request scope (for testing)

#### Returns

`void`

***

### init()

```ts
init(): void;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Called when instance is created

#### Returns

`void`

***

### find()

```ts
find<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextFind<T>, conditions: Conds, options?: SelectOptions): Promise<InstanceType<T>[]>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Intercept find()

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `InstanceType<typeof Middleware>` |
| `model` | `T` |
| `next` | [`NextFind`](../README.md#nextfind)`<T>` |
| `conditions` | [`Conds`](../README.md#conds) |
| `options?` | [`SelectOptions`](../interfaces/SelectOptions.md) |

#### Returns

`Promise<InstanceType<T>[]>`

***

### findOne()

```ts
findOne<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextFindOne<T>, conditions: Conds, options?: SelectOptions): Promise<InstanceType<T> | null>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Intercept findOne()

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `InstanceType<typeof Middleware>` |
| `model` | `T` |
| `next` | [`NextFindOne`](../README.md#nextfindone)`<T>` |
| `conditions` | [`Conds`](../README.md#conds) |
| `options?` | [`SelectOptions`](../interfaces/SelectOptions.md) |

#### Returns

`Promise<InstanceType<T> | null>`

***

### findById()

```ts
findById<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextFindById<T>, id: unknown | PkeyResult, options?: SelectOptions): Promise<InstanceType<T>[]>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Intercept findById()

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `InstanceType<typeof Middleware>` |
| `model` | `T` |
| `next` | [`NextFindById`](../README.md#nextfindbyid)`<T>` |
| `id` | `unknown \|`[`PkeyResult`](../interfaces/PkeyResult.md) |
| `options?` | [`SelectOptions`](../interfaces/SelectOptions.md) |

#### Returns

`Promise<InstanceType<T>[]>`

***

### count()

```ts
count<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextCount, conditions: Conds): Promise<number>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Intercept count()

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `InstanceType<typeof Middleware>` |
| `model` | `T` |
| `next` | [`NextCount`](../README.md#nextcount) |
| `conditions` | [`Conds`](../README.md#conds) |

#### Returns

`Promise<number>`

***

### create()

```ts
create<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextCreate, pairs: readonly (readonly [Column<any, any>, any])[], options?: InsertOptions): Promise<PkeyResult | null>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Intercept create()

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `InstanceType<typeof Middleware>` |
| `model` | `T` |
| `next` | [`NextCreate`](../README.md#nextcreate) |
| `pairs` | `readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[]` |
| `options?` | [`InsertOptions`](../interfaces/InsertOptions.md) |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`| null>`

***

### createMany()

```ts
createMany<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextCreateMany, pairsArray: readonly (readonly (readonly [Column<any, any>, any])[])[], options?: InsertOptions): Promise<PkeyResult | null>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Intercept createMany()

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `InstanceType<typeof Middleware>` |
| `model` | `T` |
| `next` | [`NextCreateMany`](../README.md#nextcreatemany) |
| `pairsArray` | `readonly (readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[])[]` |
| `options?` | [`InsertOptions`](../interfaces/InsertOptions.md) |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`| null>`

***

### update()

```ts
update<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextUpdate, conditions: Conds, values: readonly (readonly [Column<any, any>, any])[], options?: UpdateOptions): Promise<PkeyResult | null>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Intercept update()

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `InstanceType<typeof Middleware>` |
| `model` | `T` |
| `next` | [`NextUpdate`](../README.md#nextupdate) |
| `conditions` | [`Conds`](../README.md#conds) |
| `values` | `readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[]` |
| `options?` | [`UpdateOptions`](../interfaces/UpdateOptions.md) |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`| null>`

***

### updateMany()

```ts
updateMany<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextUpdateMany, records: readonly (readonly (readonly [Column<any, any>, any])[])[], options?: UpdateManyOptions): Promise<PkeyResult | null>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Intercept updateMany()

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `InstanceType<typeof Middleware>` |
| `model` | `T` |
| `next` | [`NextUpdateMany`](../README.md#nextupdatemany) |
| `records` | `readonly (readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[])[]` |
| `options?` | [`UpdateManyOptions`](../interfaces/UpdateManyOptions.md) |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`| null>`

***

### delete()

```ts
delete<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextDelete, conditions: Conds, options?: DeleteOptions): Promise<PkeyResult | null>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Intercept delete()

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `InstanceType<typeof Middleware>` |
| `model` | `T` |
| `next` | [`NextDelete`](../README.md#nextdelete) |
| `conditions` | [`Conds`](../README.md#conds) |
| `options?` | [`DeleteOptions`](../interfaces/DeleteOptions.md) |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`| null>`

***

### execute()

```ts
execute(this: InstanceType<typeof Middleware>, next: NextExecute, sql: string, params?: unknown[]): Promise<ExecuteResult>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Intercept execute()

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `InstanceType<typeof Middleware>` |
| `next` | [`NextExecute`](../README.md#nextexecute) |
| `sql` | `string` |
| `params?` | `unknown[]` |

#### Returns

`Promise<`[`ExecuteResult`](../interfaces/ExecuteResult.md)`>`

***

### query()

```ts
query<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextQuery<T>, sql: string, params?: unknown[]): Promise<InstanceType<T>[]>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Intercept query()

#### Type Parameters

| Type Parameter |
| ------ |
| `T extends typeof DBModel` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `InstanceType<typeof Middleware>` |
| `model` | `T` |
| `next` | [`NextQuery`](../README.md#nextquery)`<T>` |
| `sql` | `string` |
| `params?` | `unknown[]` |

#### Returns

`Promise<InstanceType<T>[]>`


<!--@embedoc:api_examples name="Middleware"-->
## Examples

```ts
class SqlLogger extends Middleware {
  statements: string[] = [];

  async execute(next: NextExecute, sql: string, params?: unknown[]) {
    this.statements.push(sql);
    return next(sql, params);
  }
}
DBModel.use(SqlLogger);
```
<!--@embedoc:end-->
