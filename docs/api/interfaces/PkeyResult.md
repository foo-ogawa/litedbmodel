[API](../README.md) / PkeyResult

# Interface: PkeyResult

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

Result of write operations when returning: true is specified.
Contains primary key column(s) and their values for affected rows.
The order is the database's `RETURNING` order, which is not guaranteed. An update returns the rows its
conditions matched and a delete the rows it removed, each once; `values` is empty when no row matched.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="key"></a> `key` | [`Column`](../interfaces/Column.md)`[]` | Primary key column(s) | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="values"></a> `values` | `unknown[][]` | 2D array of primary key values (each inner array is one row's PK values) | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |


<!--@embedoc:api_examples name="PkeyResult"-->
<!-- no example -->
<!--@embedoc:end-->
