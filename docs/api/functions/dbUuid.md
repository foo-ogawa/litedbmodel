[API](../README.md) / dbUuid

# Function: dbUuid()

```ts
function dbUuid(value: string, operator?: string): DBCast;
```

Defined in: [DBValues.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBValues.ts)

Create a type-cast UUID value

## Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `value` | `string` | The UUID string value |
| `operator?` | `string` | The comparison operator (default: '=') **Default** `'='` |

## Returns

[`DBCast`](../classes/DBCast.md)


<!--@embedoc:api_examples name="dbUuid"-->
<!-- no example -->
<!--@embedoc:end-->
