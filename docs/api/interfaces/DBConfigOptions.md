[API](../README.md) / DBConfigOptions

# Interface: DBConfigOptions

Defined in: [types.ts:312](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L312)

Options for database configuration.
Used with DBModel.setConfig() and DBModel.createDBBase().

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="writerconfig"></a> `writerConfig?` | [`DBConfig`](../interfaces/DBConfig.md) | Writer database configuration for reader/writer separation | [types.ts:314](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L314) |
| <a id="logger"></a> `logger?` | `Logger` | Logger instance | [types.ts:316](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L316) |
| <a id="findhardlimit"></a> `findHardLimit?` | `number \| null` | Hard limit for find() - throws if exceeded | [types.ts:318](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L318) |
| <a id="hasmanyhardlimit"></a> `hasManyHardLimit?` | `number \| null` | Hard limit for hasMany lazy loading - throws if exceeded | [types.ts:320](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L320) |
| <a id="usewriteraftertransaction"></a> `useWriterAfterTransaction?` | `boolean` | Keep using writer connection after transaction completes. Helps avoid stale reads due to replication lag. Inside a request scope, once the request has used a database's writer it stays on that writer to the end of the request, whatever this setting.<br><br>**Default** `true` | [types.ts:327](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L327) |
| <a id="writerstickyduration"></a> `writerStickyDuration?` | `number` | Duration (in milliseconds) to keep using writer after transaction. Only applies when useWriterAfterTransaction is true. Inside a request scope a database whose writer the request used stays on that writer to the end of the request, also after this duration.<br><br>**Default** `5000` | [types.ts:334](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L334) |

