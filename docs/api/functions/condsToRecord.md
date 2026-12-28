[API](../README.md) / condsToRecord

# Function: condsToRecord()

```ts
function condsToRecord(conditions: Conds, typeCast?: DriverTypeCast, isOneValue?: (column: string, text?: boolean) => boolean): Record<string, unknown>;
```

Defined in: [Column.ts:1201](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/Column.ts#L1201)

## Parameters

| Parameter | Type |
| ------ | ------ |
| `conditions` | `Conds` |
| `typeCast?` | `DriverTypeCast` |
| `isOneValue?` | `(`[`column`](../README.md#column)`: string, text?: boolean) => boolean` |

## Returns

`Record<string, unknown>`

