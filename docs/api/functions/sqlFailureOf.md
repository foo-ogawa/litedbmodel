[API](../README.md) / sqlFailureOf

# Function: sqlFailureOf()

```ts
function sqlFailureOf(e: unknown): SqlFailureInfo | undefined;
```

Defined in: [scp/errors.ts:158](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/errors.ts#L158)

Tell what a failure of generated code, of a transaction or of `DBModel` was: which constraint it broke, or
whether a retry can succeed. The error itself is the driver's own and stays as it was thrown. `undefined`
when it is neither the database's answer nor a write refused for want of a transaction (a lost connection, an error
of the application).

## Parameters

| Parameter | Type |
| ------ | ------ |
| `e` | `unknown` |

## Returns

[`SqlFailureInfo`](../interfaces/SqlFailureInfo.md)`| undefined`

