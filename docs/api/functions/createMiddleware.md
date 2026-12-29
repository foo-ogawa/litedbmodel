[API](../README.md) / createMiddleware

# Function: createMiddleware()

```ts
function createMiddleware<S extends object = Record<string, never>>(config: MiddlewareConfig<S>): CreatedMiddlewareClass<S>;
```

Defined in: [Middleware.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Middleware.ts)

Create a middleware class from a configuration object.

This is a simpler alternative to extending the Middleware class directly.
Relation loads do not call the method hooks (`find` and so on): they pass through `query` and `execute`.
Each request (a [`Middleware.run`](../classes/Middleware.md#run) scope) gets its own copy of the state object.

## Type Parameters

| Type Parameter |
| ------ |
| `S extends object = Record<string, never>` |

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `config` | [`MiddlewareConfig`](../interfaces/MiddlewareConfig.md)`<S>` | Middleware configuration with state and hook functions |

## Returns

[`CreatedMiddlewareClass`](../interfaces/CreatedMiddlewareClass.md)`<S>`

A middleware class that can be passed to DBModel.use()


<!--@embedoc:api_examples name="createMiddleware"-->
## Examples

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

```ts
// At the request entry
Tenant.getCurrentContext().tenantId = 1n;
const docs = await Doc.find([]); // only the rows of tenant 1
```

```ts
// A relation is read with `query()`, not with `find()`: filter its rows here
const TenantPapers = createMiddleware({
  state: { tenantId: 0n },
  async query(model, next, sql, params) {
    const rows = await next(sql, params);
    if (model.getTableName() !== 'papers') return rows;
    return rows.filter((row) => (row as PaperModel).tenant_id === this.tenantId);
  },
});
const remove = DBModel.use(TenantPapers);
```
<!--@embedoc:end-->
