[API](../README.md) / dbCastIn

# Function: dbCastIn()

```ts
function dbCastIn(values: unknown[], sqlType: string): DBCastArray;
```

Defined in: [DBValues.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBValues.ts)

Create a type-cast array for IN clause

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `values` | `unknown[]` | Array of values |
| `sqlType` | `string` | The SQL type to cast each value to |

## Returns

[`DBCastArray`](../classes/DBCastArray.md)


<!--@embedoc:api_examples name="dbCastIn"-->
<!-- no example -->
<!--@embedoc:end-->
