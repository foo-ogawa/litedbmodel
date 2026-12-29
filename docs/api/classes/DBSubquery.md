[API](../README.md) / DBSubquery

# Class: DBSubquery

Defined in: [DBValues.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBValues.ts)

Subquery value for IN/NOT IN conditions.
Supports both single and composite key subqueries.
Uses table.column format for unambiguous column references.

## Extends

- `DBToken`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="parentcolumns"></a> `parentColumns` (readonly) | `ColumnRef[]` |  | [DBValues.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBValues.ts) |
| <a id="tablename"></a> `tableName` (readonly) | `string` |  | [DBValues.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBValues.ts) |
| <a id="selectcolumns"></a> `selectColumns` (readonly) | `ColumnRef[]` |  | [DBValues.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBValues.ts) |
| <a id="conditions"></a> `conditions` (readonly) | `SubqueryCondition[]` |  | [DBValues.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBValues.ts) |
| <a id="subqueryoperator"></a> `subqueryOperator?` (readonly) | `'IN' \| 'NOT IN'` |  | [DBValues.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBValues.ts) |


<!--@embedoc:api_examples name="DBSubquery"-->
<!-- no example -->
<!--@embedoc:end-->
