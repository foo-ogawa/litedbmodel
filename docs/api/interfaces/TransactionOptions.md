[API](../README.md) / TransactionOptions

# Interface: TransactionOptions

Defined in: [types.ts:281](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L281)

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="retryonerror"></a> `retryOnError?` | `boolean` |  | [types.ts:282](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L282) |
| <a id="retrylimit"></a> `retryLimit?` | `number` |  | [types.ts:283](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L283) |
| <a id="retryduration"></a> `retryDuration?` | `number` |  | [types.ts:284](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L284) |
| <a id="rollbackonly"></a> `rollbackOnly?` | `boolean` | If true, always rollback instead of commit (useful for preview/dry-run) | [types.ts:286](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L286) |
| <a id="usewriteraftertransaction"></a> `useWriterAfterTransaction?` | `boolean` | Override global useWriterAfterTransaction for this transaction. If true, subsequent reads will use writer connection for writerStickyDuration.<br><br>**Default** `Uses global setting (true by default)` | [types.ts:292](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L292) |
| <a id="connection"></a> `connection?` | `DBConnection` | A connection acquired with `DBModel.acquireConnection()`. The transaction runs on it instead of taking a new one, and it is not released after COMMIT or ROLLBACK (the caller that acquired it releases it). A connection error is not retried (the connection cannot be taken again); a deadlock or serialization failure is retried on the same connection after ROLLBACK. | [types.ts:299](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L299) |

