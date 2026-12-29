[API](../README.md) / SqlOutsideScopeError

# Class: SqlOutsideScopeError

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

Error thrown when SQL runs where no request scope holds its connection: outside any request scope,
or in a `Middleware.run` scope whose end is not known (its function returned no Promise, outside an
HTTP request). The message names the line to add.

## Extends

- `Error`

## Constructors

### constructor

```ts
new SqlOutsideScopeError(message: string): SqlOutsideScopeError;
```

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `message` | `string` |


<!--@embedoc:api_examples name="SqlOutsideScopeError"-->
<!-- no example -->
<!--@embedoc:end-->
