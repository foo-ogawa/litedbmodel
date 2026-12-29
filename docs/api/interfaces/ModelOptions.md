[API](../README.md) / ModelOptions

# Interface: ModelOptions

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

Options for the

## Model

decorator.
All options use lazy evaluation (functions) to support forward references.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="order"></a> `order?` | `() =>`[`OrderSpec`](../README.md#orderspec) | DEFAULT_ORDER: Returns OrderSpec for default ordering | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="filter"></a> `filter?` | `() =>`[`Conds`](../README.md#conds)`\| CondObject` | FIND_FILTER: conditions added to every operation on the model's existing rows (find / findById / count / update / delete / updateMany / relations), not to create / createMany, raw SQL or exists() / inSubquery() subqueries. An update or delete still needs conditions of its own. Name columns without the table (`[Entry.is_deleted, false]`): updateMany aliases the table. | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="select"></a> `select?` | `string` | SELECT_COLUMN: Column selection string (default: '*') | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="updatetable"></a> `updateTable?` | `string` | UPDATE_TABLE_NAME: Table name for INSERT/UPDATE operations | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="group"></a> `group?` | `() =>`[`Column`](../interfaces/Column.md)`\|`[`Column`](../interfaces/Column.md)`[] \| string` | DEFAULT_GROUP: Returns Column(s) or string for default grouping | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="connection"></a> `connection?` | `string` | CONNECTION: the name of the database this model lives in, when there is more than one. Absent means the default connection. Generated code routes every statement of this model to the driver registered under the name, and refuses a name that is not registered. | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |


<!--@embedoc:api_examples name="ModelOptions"-->
<!-- no example -->
<!--@embedoc:end-->
