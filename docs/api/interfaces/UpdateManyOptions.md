[API](../README.md) / UpdateManyOptions

# Interface: UpdateManyOptions

Defined in: [types.ts:249](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L249)

Options for updateMany operation.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="keycolumns"></a> `keyColumns` | [`Column`](../interfaces/Column.md)`\|`[`Column`](../interfaces/Column.md)`[]` | Columns that identify each row (used in WHERE/JOIN clause). Must uniquely identify rows (primary key or unique constraint). | [types.ts:254](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L254) |
| <a id="returning"></a> `returning?` | `boolean` | If true, return PkeyResult with affected primary keys. If false (default), return null for better performance. | [types.ts:259](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L259) |

