[API](../README.md) / UpdateManyOptions

# Interface: UpdateManyOptions

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

Options for updateMany operation.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="keycolumns"></a> `keyColumns` | [`Column`](../interfaces/Column.md)`\|`[`Column`](../interfaces/Column.md)`[]` | Columns that identify each row (used in WHERE/JOIN clause). Must uniquely identify rows (primary key or unique constraint). | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="returning"></a> `returning?` | `boolean` | If true, return PkeyResult with affected primary keys. If false (default), return null for better performance. | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |


<!--@embedoc:api_examples name="UpdateManyOptions"-->
<!-- no example -->
<!--@embedoc:end-->
