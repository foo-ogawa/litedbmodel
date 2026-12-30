[API](../README.md) / parentRef

# Function: parentRef()

```ts
function parentRef(column: ColumnRef): DBParentRef;
```

Defined in: [DBValues.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBValues.ts)

Create a parent table column reference for correlated subqueries.

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `column` | `ColumnRef` | The column from the parent (outer) query (type-safe Column reference) |

## Returns

[`DBParentRef`](../classes/DBParentRef.md)

DBParentRef instance


<!--@embedoc:api_examples name="parentRef"-->
## Examples

```ts
const withOrders = await User.find([
  User.exists([[Order.user_id, parentRef(User.id)]]),
]);
const withoutOrders = await User.find([
  User.notExists([[Order.user_id, parentRef(User.id)]]),
]);
```
<!--@embedoc:end-->
