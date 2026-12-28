[API](../README.md) / condsToRecord

# Function: condsToRecord()

```ts
function condsToRecord(conditions: Conds, typeCast?: DriverTypeCast, qualifier?: string, isOneValue?: (column: string) => boolean): Record<string, unknown>;
```

Defined in: [Column.ts:1124](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts#L1124)

## Parameters

| Parameter | Type |
| ------ | ------ |
| `conditions` | `Conds` |
| `typeCast?` | `DriverTypeCast` |
| `qualifier?` | `string` |
| `isOneValue?` | `(`[`column`](../README.md#column)`: string) => boolean` |

## Returns

`Record<string, unknown>`

