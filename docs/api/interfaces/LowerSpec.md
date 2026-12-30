[API](../README.md) / LowerSpec

# Interface: LowerSpec

Defined in: [scp/emit/lower.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/emit/lower.ts)

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="source"></a> `source` (readonly) | `string` | The path of the TypeScript file that declares the class. | [scp/emit/lower.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/emit/lower.ts) |
| <a id="behavior"></a> `behavior` (readonly) | `string` | The class, whose `@behavior static` methods are read. | [scp/emit/lower.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/emit/lower.ts) |
| <a id="dialect"></a> `dialect` (readonly) | `DialectName` | The database the generated code runs on. | [scp/emit/lower.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/emit/lower.ts) |
| <a id="language"></a> `language?` (readonly) | `TargetLanguage` | The language the module is generated for. Default `typescript`. | [scp/emit/lower.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/emit/lower.ts) |
| <a id="leafimport"></a> `leafImport?` (readonly) | `string` | Where the module imports `Db` from, as seen from its own file. Default `litedbmodel/scp`. | [scp/emit/lower.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/emit/lower.ts) |
| <a id="findhardlimit"></a> `findHardLimit?` (readonly) | `number \| null` | The limit the application gives `DBModel.setConfig`: it is part of the generated statements. Default: what the models have now. | [scp/emit/lower.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/emit/lower.ts) |
| <a id="hasmanyhardlimit"></a> `hasManyHardLimit?` (readonly) | `number \| null` | The same, for a `hasMany` relation without a `hardLimit` of its own. | [scp/emit/lower.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/emit/lower.ts) |


<!--@embedoc:api_examples name="LowerSpec"-->
<!-- no example -->
<!--@embedoc:end-->
