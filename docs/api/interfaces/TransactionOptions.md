[API](../README.md) / TransactionOptions

# Interface: TransactionOptions

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="retryonerror"></a> `retryOnError?` | `boolean` | Run the function again after a deadlock, a serialization failure or a connection error (default: true) | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="retrylimit"></a> `retryLimit?` | `number` | Attempts in total (default: 3) | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="retryduration"></a> `retryDuration?` | `number` | Milliseconds before the second attempt; each further one waits twice as long (default: 200) | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="rollbackonly"></a> `rollbackOnly?` | `boolean` | If true, always rollback instead of commit (useful for preview/dry-run) | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="connection"></a> `connection?` | [`DBConnection`](../interfaces/DBConnection.md) | A connection acquired with `DBModel.acquireConnection()`. The transaction runs on it instead of taking a new one, and it is not released after COMMIT or ROLLBACK (the caller that acquired it releases it). A connection error is not retried (the connection cannot be taken again); a deadlock or serialization failure is retried on the same connection after ROLLBACK. Inside an enclosing transaction it must be the enclosing transaction's own connection (else an error). One of another database is an error. | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |


<!--@embedoc:api_examples name="TransactionOptions"-->
<!-- no example -->
<!--@embedoc:end-->
