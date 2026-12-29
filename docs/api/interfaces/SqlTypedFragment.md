[API](../README.md) / SqlTypedFragment

# Interface: SqlTypedFragment\<V, M\>

Defined in: [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts)

A typed SQL fragment that preserves the Column's value type.
Used as the first element of a condition tuple (Pattern A).

## Type Parameters

| Type Parameter | Description |
| ------ | ------ |
| `V = unknown` | The value type of the referenced Column |
| `M = unknown` | The model type the Column belongs to |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="_tag"></a> `_tag` (readonly) | `'SqlTypedFragment'` |  | [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts) |
| <a id="sql"></a> `sql` (readonly) | `string` |  | [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts) |
| <a id="params"></a> `params` (readonly) | `readonly unknown[]` |  | [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts) |


<!--@embedoc:api_examples name="SqlTypedFragment"-->
<!-- no example -->
<!--@embedoc:end-->
