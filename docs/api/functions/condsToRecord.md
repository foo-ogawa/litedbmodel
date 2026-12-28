[API](../README.md) / condsToRecord

# Function: condsToRecord()

```ts
function condsToRecord(conditions: Conds, typeCast?: DriverTypeCast, qualifier?: string, isOneValue?: (column: string, text?: boolean) => boolean): Record<string, unknown>;
```

Defined in: [Column.ts:1214](https://github.com/foo-ogawa/litedbmodel/blob/main/src/Column.ts#L1214)

## Parameters

| Parameter | Type |
| ------ | ------ |
| `conditions` | `Conds` |
| `typeCast?` | `DriverTypeCast` |
| `qualifier?` | `string` |
| `isOneValue?` | `(`[`column`](../README.md#column)`: string, text?: boolean) => boolean` |

## Returns

`Record<string, unknown>`

