[API](../README.md) / dbIn

# Function: dbIn()

```ts
function dbIn(values: unknown[]): DBArrayValue;
```

Defined in: [DBValues.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBValues.ts)

Create an array value for IN clause

## Parameters

| Parameter | Type |
| ------ | ------ |
| `values` | `unknown[]` |

## Returns

[`DBArrayValue`](../classes/DBArrayValue.md)


<!--@embedoc:api_examples name="dbIn"-->
## Examples

```ts
const alive = await User.find([[User.deleted_at, dbNull()]]);
const deleted = await User.find([[User.deleted_at, dbNotNull()]]);
const active = await User.find([[User.active, dbTrue()]]);
const inactive = await User.find([[User.active, dbFalse()]]);
const listed = await User.find([[User.status, dbIn(['active', 'pending'])]]);
```
<!--@embedoc:end-->
