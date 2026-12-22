[API](../README.md) / TransactionOptions

# Interface: TransactionOptions

Defined in: [types.ts:315](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L315)

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="retryonerror"></a> `retryOnError?` | `boolean` |  | [types.ts:316](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L316) |
| <a id="retrylimit"></a> `retryLimit?` | `number` |  | [types.ts:317](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L317) |
| <a id="retryduration"></a> `retryDuration?` | `number` |  | [types.ts:318](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L318) |
| <a id="rollbackonly"></a> `rollbackOnly?` | `boolean` | If true, always rollback instead of commit (useful for preview/dry-run) | [types.ts:320](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L320) |
| <a id="usewriteraftertransaction"></a> `useWriterAfterTransaction?` | `boolean` | Override global useWriterAfterTransaction for this transaction. If true, subsequent reads will use writer connection for writerStickyDuration.<br><br>**Default** `Uses global setting (true by default)` | [types.ts:326](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L326) |
| <a id="connection"></a> `connection?` | `DBConnection` | A connection acquired with `DBModel.acquireConnection()`. The transaction runs on it instead of taking a new one, and it is not released after COMMIT or ROLLBACK (the caller that acquired it releases it). A connection error is not retried (the connection cannot be taken again); a deadlock or serialization failure is retried on the same connection after ROLLBACK. Inside an enclosing transaction it must be the enclosing transaction's own connection (else an error). | [types.ts:334](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L334) |

