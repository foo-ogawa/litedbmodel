[API](../README.md) / condsToRecord

# Function: condsToRecord()

```ts
function condsToRecord(conditions: Conds, typeCast?: DriverTypeCast, isOneValue?: (column: string) => boolean): Record<string, unknown>;
```

Defined in: [Column.ts:1134](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Column.ts#L1134)

## Parameters

| Parameter | Type |
| ------ | ------ |
| `conditions` | `Conds` |
| `typeCast?` | `DriverTypeCast` |
| `isOneValue?` | `(`[`column`](../README.md#column)`: string) => boolean` |

## Returns

`Record<string, unknown>`

