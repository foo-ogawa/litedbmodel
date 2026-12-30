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
| <a id="typesin"></a> `typesIn?` (readonly) | `string` | Where the types of the rows are, for the code that uses them: the import path of the package of `out` in Go, the package of `out` in Python, a namespace in PHP. By default it is found from the `go.mod` or the `__init__.py` files above `out`, and in PHP is that of the other classes of `out`, `BehaviorContractsNative\\<behavior>`. | [scp/emit/generate.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/emit/generate.ts) |


<!--@embedoc:api_examples name="GenerateSpec"-->
<!-- no example -->
<!--@embedoc:end-->
