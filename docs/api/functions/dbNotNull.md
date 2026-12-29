[API](../README.md) / dbNotNull

# Function: dbNotNull()

```ts
function dbNotNull(): DBNotNullValue;
```

Defined in: [DBValues.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBValues.ts)

Create a NOT NULL value

## Returns

[`DBNotNullValue`](../classes/DBNotNullValue.md)


<!--@embedoc:api_examples name="dbNotNull"-->
## Examples

```ts
const alive = await User.find([[User.deleted_at, dbNull()]]);
const deleted = await User.find([[User.deleted_at, dbNotNull()]]);
const active = await User.find([[User.active, dbTrue()]]);
const inactive = await User.find([[User.active, dbFalse()]]);
const listed = await User.find([[User.status, dbIn(['active', 'pending'])]]);
```
<!--@embedoc:end-->
