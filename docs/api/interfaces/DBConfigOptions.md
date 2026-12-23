[API](../README.md) / DBConfigOptions

# Interface: DBConfigOptions

Defined in: [types.ts:355](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L355)

Options for database configuration.
Used with DBModel.setConfig() and DBModel.createDBBase().

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="writerconfig"></a> `writerConfig?` | [`DBConfig`](../interfaces/DBConfig.md) | Writer database configuration for reader/writer separation | [types.ts:357](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L357) |
| <a id="logger"></a> `logger?` | `Logger` | Logger instance | [types.ts:359](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L359) |
| <a id="findhardlimit"></a> `findHardLimit?` | `number \| null` | Hard limit for find() - throws if exceeded | [types.ts:361](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L361) |
| <a id="hasmanyhardlimit"></a> `hasManyHardLimit?` | `number \| null` | Hard limit for hasMany lazy loading - throws if exceeded | [types.ts:363](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L363) |
| <a id="usewriteraftertransaction"></a> `useWriterAfterTransaction?` | `boolean` | Keep using writer connection after transaction completes. Helps avoid stale reads due to replication lag.<br><br>**Default** `true` | [types.ts:369](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L369) |
| <a id="writerstickyduration"></a> `writerStickyDuration?` | `number` | Duration (in milliseconds) to keep using writer after transaction. Only applies when useWriterAfterTransaction is true.<br><br>**Default** `5000` | [types.ts:375](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L375) |

