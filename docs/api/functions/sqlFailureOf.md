[API](../README.md) / sqlFailureOf

# Function: sqlFailureOf()

```ts
function sqlFailureOf(e: unknown): SqlFailureInfo | undefined;
```

Defined in: [scp/errors.ts:149](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/errors.ts#L149)

Tell what a failure of generated code, of a transaction or of `DBModel` was: which constraint it broke, or
whether a retry can succeed. The error itself is the driver's own and stays as it was thrown. `undefined`
when the database did not answer with it (a lost connection, an error of the application).

## Parameters

| Parameter | Type |
| ------ | ------ |
| `e` | `unknown` |

## Returns

[`SqlFailureInfo`](../interfaces/SqlFailureInfo.md)`| undefined`

