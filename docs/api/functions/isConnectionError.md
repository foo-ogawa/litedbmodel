[API](../README.md) / isConnectionError

# Function: isConnectionError()

```ts
function isConnectionError(error: Error): boolean;
```

Defined in: [connection-errors.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/connection-errors.ts)

Check if an error indicates a broken/stale connection.
The retries of a transaction and of a read use it too. A failure the database
gave a number (`dbErrorCode`) is decided by the number; the message only for one without.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `error` | `Error` |

## Returns

`boolean`


<!--@embedoc:api_examples name="isConnectionError"-->
<!-- no example -->
<!--@embedoc:end-->
