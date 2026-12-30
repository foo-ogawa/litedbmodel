[API](../README.md) / RelationDecoratorOptions

# Interface: RelationDecoratorOptions

Defined in: [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts)

Relation options (order, where, limit)

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="order"></a> `order?` | `() =>`[`OrderSpec`](../README.md#orderspec) | Order by specification | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="where"></a> `where?` | `() =>`[`Conds`](../README.md#conds)`\| CondObject` | Additional filter conditions | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="limit"></a> `limit?` | `number` | SQL LIMIT for hasMany relations. Limits the number of records returned per parent key. Uses LATERAL JOIN (PostgreSQL) or ROW_NUMBER (MySQL/SQLite) for efficient batch loading. Give `order` with it: without one, which records come back is undefined. | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |
| <a id="hardlimit"></a> `hardLimit?` | `number \| null` | Hard limit for hasMany relations (throws exception if exceeded). Overrides the global hasManyHardLimit setting. Set to null to disable the limit check for this relation. | [decorators.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/decorators.ts) |


<!--@embedoc:api_examples name="RelationDecoratorOptions"-->
<!-- no example -->
<!--@embedoc:end-->
