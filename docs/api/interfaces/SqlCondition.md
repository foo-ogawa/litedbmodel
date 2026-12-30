[API](../README.md) / SqlCondition

# Interface: SqlCondition\<M\>

Defined in: [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts)

A SQL condition with embedded parameter values.
Used for Pattern B (value-embedded) conditions and value-free conditions (IS NULL).

## Type Parameters

| Type Parameter | Description |
| ------ | ------ |
| `M = unknown` | The model type the Column belongs to |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="_tag"></a> `_tag` (readonly) | `'SqlCondition'` |  | [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts) |
| <a id="sql"></a> `sql` (readonly) | `string` |  | [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts) |
| <a id="params"></a> `params` (readonly) | `readonly unknown[]` |  | [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts) |


<!--@embedoc:api_examples name="SqlCondition"-->
<!-- no example -->
<!--@embedoc:end-->
