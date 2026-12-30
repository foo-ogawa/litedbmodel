[API](../README.md) / dbNull

# Function: dbNull()

```ts
function dbNull(): DBNullValue;
```

Defined in: [DBValues.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBValues.ts)

Create a NULL value

## Returns

[`DBNullValue`](../classes/DBNullValue.md)


<!--@embedoc:api_examples name="dbNull"-->
## Examples

```ts
const alive = await User.find([[User.deleted_at, dbNull()]]);
const deleted = await User.find([[User.deleted_at, dbNotNull()]]);
const active = await User.find([[User.active, dbTrue()]]);
const inactive = await User.find([[User.active, dbFalse()]]);
const listed = await User.find([[User.status, dbIn(['active', 'pending'])]]);
```
<!--@embedoc:end-->
