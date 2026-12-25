[API](../README.md) / Middleware

# Abstract Class: Middleware

Defined in: [Middleware.ts:137](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L137)

Base class for middlewares.

Middlewares keep per-request instances in AsyncLocalStorage. A request is the scope opened by
[`Middleware.run`](../classes/Middleware.md#run) at the request entry; on first access within it, a new instance is created.

Middleware hooks are called in the following flow:
- Method-level: `find`, `findOne`, `findById`, `count`, `create`, `createMany`, `update`, `updateMany`, `delete`
- Instantiation-level: `query` — returns model instances from raw SQL
- SQL-level: `execute` — intercepts ALL SQL queries

## Example

```typescript
class LoggerMiddleware extends Middleware {
  logs: string[] = [];

  async execute(next: NextExecute, sql: string, params?: unknown[]) {
    this.logs.push(sql);
    return next(sql, params);
  }

  getLogs() {
    return this.logs;
  }
}

// Register
DBModel.use(LoggerMiddleware);

// One request
await Middleware.run(async () => {
  await handleRequest();
  console.log(LoggerMiddleware.getCurrentContext().getLogs());
});
```

## Methods

### getCurrentContext()

```ts
static getCurrentContext<T extends Middleware>(this: new () => T): T;
```

Defined in: [Middleware.ts:143](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L143)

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
static run<R>(fn: () => R): R;
```

Defined in: [Middleware.ts:192](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L192)

Run `fn` as one request. Call it at the request entry. Everything `fn` does (directly or through
DBModel operations, at any `await` depth) shares the request's state and no other request sees
it: the middleware instances, the request's connections, and the request's commits that make its
later reads go to the writer (writer-sticky). `Middleware.run` opens a new request; `X.run` inside a
request gives `X` a fresh instance and keeps the rest of the enclosing request.

**Connections.** The request holds one connection per pool: taken at its first statement on that
pool, used by every later statement (transactions included, one statement at a time), and given back
at the end of the request. A pool the request does not use is never taken from. Which server a
statement goes to is decided as outside a request (a write, `withWriter`, and a read within
`writerStickyDuration` of the request's commit go to the writer); once the request has used a
database's writer, every later statement of the request on that database uses the writer until the
end of the request — it does not return to the reader when `writerStickyDuration` has passed. A
statement outside a transaction waits for the transaction on the same connection, at most as long as
for a connection from the pool. Statements still running after the end take a connection each, of the
writer's pool if the request used the writer.

The end of the request:
- `fn` returns a Promise ⇒ when it settles, fulfilled or rejected; `run` then settles the same way;
- `fn` returns anything else (the `done` callback form) on a Node HTTP server ⇒ when the response
  closes (it ended, or the client went away);
- `fn` returns anything else outside an HTTP request ⇒ not known: the request holds no connections,
  and each statement takes its own.

On a Node HTTP server each HTTP request is a request already, until its response closes, without
`Middleware.run`. Inside a request that still holds its connections (an HTTP request, an enclosing
`Middleware.run`), `Middleware.run` uses that request's connections — one per pool per request — and
they are given back at that request's end, not at the end of the inner `fn`.

#### Example

```typescript
// A batch: one connection per database for the whole batch
await Middleware.run(async () => {
  await runBatch();
});
```

#### Type Parameters

| Type Parameter |
| ------ |
| `R` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `fn` | `() => R` |

#### Returns

`R`

***

### hasContext()

```ts
static hasContext(): boolean;
```

Defined in: [Middleware.ts:203](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L203)

Check if the current request scope holds an instance of this middleware

#### Returns

`boolean`

***

### clearContext()

```ts
static clearContext(): void;
```

Defined in: [Middleware.ts:210](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L210)

Drop this middleware's instance from the current request scope (for testing)

#### Returns

`void`

***

### init()

```ts
init(): void;
```

Defined in: [Middleware.ts:219](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L219)

Called when instance is created

#### Returns

`void`

***

### find()

```ts
find<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextFind<T>, conditions: Conds, options?: SelectOptions): Promise<InstanceType<T>[]>;
```

Defined in: [Middleware.ts:222](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L222)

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
| `next` | `NextFind<T>` |
| `conditions` | `Conds` |
| `options?` | [`SelectOptions`](../interfaces/SelectOptions.md) |

#### Returns

`Promise<InstanceType<T>[]>`

***

### findOne()

```ts
findOne<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextFindOne<T>, conditions: Conds, options?: SelectOptions): Promise<InstanceType<T> | null>;
```

Defined in: [Middleware.ts:231](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L231)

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
| `next` | `NextFindOne<T>` |
| `conditions` | `Conds` |
| `options?` | [`SelectOptions`](../interfaces/SelectOptions.md) |

#### Returns

`Promise<InstanceType<T> | null>`

***

### findById()

```ts
findById<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextFindById<T>, id: unknown | PkeyResult, options?: SelectOptions): Promise<InstanceType<T>[]>;
```

Defined in: [Middleware.ts:240](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L240)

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
| `next` | `NextFindById<T>` |
| `id` | `unknown \|`[`PkeyResult`](../interfaces/PkeyResult.md) |
| `options?` | [`SelectOptions`](../interfaces/SelectOptions.md) |

#### Returns

`Promise<InstanceType<T>[]>`

***

### count()

```ts
count<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextCount, conditions: Conds): Promise<number>;
```

Defined in: [Middleware.ts:249](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L249)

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
| `next` | `NextCount` |
| `conditions` | `Conds` |

#### Returns

`Promise<number>`

***

### create()

```ts
create<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextCreate, pairs: readonly (readonly [Column<any, any>, any])[], options?: InsertOptions): Promise<PkeyResult | null>;
```

Defined in: [Middleware.ts:257](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L257)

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
| `next` | `NextCreate` |
| `pairs` | `readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[]` |
| `options?` | [`InsertOptions`](../interfaces/InsertOptions.md) |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`| null>`

***

### createMany()

```ts
createMany<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextCreateMany, pairsArray: readonly (readonly (readonly [Column<any, any>, any])[])[], options?: InsertOptions): Promise<PkeyResult | null>;
```

Defined in: [Middleware.ts:266](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L266)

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
| `next` | `NextCreateMany` |
| `pairsArray` | `readonly (readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[])[]` |
| `options?` | [`InsertOptions`](../interfaces/InsertOptions.md) |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`| null>`

***

### update()

```ts
update<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextUpdate, conditions: Conds, values: readonly (readonly [Column<any, any>, any])[], options?: UpdateOptions): Promise<PkeyResult | null>;
```

Defined in: [Middleware.ts:275](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L275)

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
| `next` | `NextUpdate` |
| `conditions` | `Conds` |
| `values` | `readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[]` |
| `options?` | [`UpdateOptions`](../interfaces/UpdateOptions.md) |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`| null>`

***

### updateMany()

```ts
updateMany<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextUpdateMany, records: readonly (readonly (readonly [Column<any, any>, any])[])[], options?: UpdateManyOptions): Promise<PkeyResult | null>;
```

Defined in: [Middleware.ts:285](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L285)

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
| `next` | `NextUpdateMany` |
| `records` | `readonly (readonly (readonly [`[`Column`](../interfaces/Column.md)`<any, any>, any])[])[]` |
| `options?` | [`UpdateManyOptions`](../interfaces/UpdateManyOptions.md) |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`| null>`

***

### delete()

```ts
delete<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextDelete, conditions: Conds, options?: DeleteOptions): Promise<PkeyResult | null>;
```

Defined in: [Middleware.ts:294](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L294)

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
| `next` | `NextDelete` |
| `conditions` | `Conds` |
| `options?` | [`DeleteOptions`](../interfaces/DeleteOptions.md) |

#### Returns

`Promise<`[`PkeyResult`](../interfaces/PkeyResult.md)`| null>`

***

### execute()

```ts
execute(this: InstanceType<typeof Middleware>, next: NextExecute, sql: string, params?: unknown[]): Promise<ExecuteResult>;
```

Defined in: [Middleware.ts:303](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L303)

Intercept execute()

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `this` | `InstanceType<typeof Middleware>` |
| `next` | `NextExecute` |
| `sql` | `string` |
| `params?` | `unknown[]` |

#### Returns

`Promise<ExecuteResult>`

***

### query()

```ts
query<T extends typeof DBModel>(this: InstanceType<typeof Middleware>, model: T, next: NextQuery<T>, sql: string, params?: unknown[]): Promise<InstanceType<T>[]>;
```

Defined in: [Middleware.ts:311](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Middleware.ts#L311)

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
| `next` | `NextQuery<T>` |
| `sql` | `string` |
| `params?` | `unknown[]` |

#### Returns

`Promise<InstanceType<T>[]>`

