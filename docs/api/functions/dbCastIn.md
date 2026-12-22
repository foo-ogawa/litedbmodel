[API](../README.md) / dbCastIn

# Function: dbCastIn()

```ts
function dbCastIn(values: unknown[], sqlType: string): DBCastArray;
```

Defined in: [DBValues.ts:572](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/DBValues.ts#L572)

Create a type-cast array for IN clause

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `values` | `unknown[]` | Array of values |
| `sqlType` | `string` | The SQL type to cast each value to |

## Returns

`DBCastArray`

