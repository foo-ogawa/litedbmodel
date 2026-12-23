[API](../README.md) / TransactionOptions

# Interface: TransactionOptions

Defined in: [types.ts:323](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L323)

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="retryonerror"></a> `retryOnError?` | `boolean` |  | [types.ts:324](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L324) |
| <a id="retrylimit"></a> `retryLimit?` | `number` |  | [types.ts:325](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L325) |
| <a id="retryduration"></a> `retryDuration?` | `number` |  | [types.ts:326](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L326) |
| <a id="rollbackonly"></a> `rollbackOnly?` | `boolean` | If true, always rollback instead of commit (useful for preview/dry-run) | [types.ts:328](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L328) |
| <a id="usewriteraftertransaction"></a> `useWriterAfterTransaction?` | `boolean` | Override global useWriterAfterTransaction for this transaction. If true, subsequent reads will use writer connection for writerStickyDuration.<br><br>**Default** `Uses global setting (true by default)` | [types.ts:334](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L334) |
| <a id="connection"></a> `connection?` | `DBConnection` | A connection acquired with `DBModel.acquireConnection()`. The transaction runs on it instead of taking a new one, and it is not released after COMMIT or ROLLBACK (the caller that acquired it releases it). A connection error is not retried (the connection cannot be taken again); a deadlock or serialization failure is retried on the same connection after ROLLBACK. Inside an enclosing transaction it must be the enclosing transaction's own connection (else an error). | [types.ts:342](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L342) |

