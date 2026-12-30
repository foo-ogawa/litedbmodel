[API](../README.md) / GenerateSpec

# Interface: GenerateSpec

Defined in: [scp/emit/generate.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/emit/generate.ts)

## Extends

- `Omit<`[`LowerSpec`](../interfaces/LowerSpec.md)`, 'language'>`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="lang"></a> `lang` (readonly) | `TargetLanguage` | The language of the generated file. | [scp/emit/generate.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/emit/generate.ts) |
| <a id="out"></a> `out` (readonly) | `string` | The path of the generated file. | [scp/emit/generate.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/emit/generate.ts) |
| <a id="runtimeimport"></a> `runtimeImport?` (readonly) | `string` | Where the file generated for TypeScript imports this library from. Default `litedbmodel`. | [scp/emit/generate.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/emit/generate.ts) |
| <a id="typesin"></a> `typesIn?` (readonly) | `string` | Import path for generated Go row types. Inferred from the go.mod above the output by default. | [scp/emit/generate.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/emit/generate.ts) |


<!--@embedoc:api_examples name="GenerateSpec"-->
<!-- no example -->
<!--@embedoc:end-->
