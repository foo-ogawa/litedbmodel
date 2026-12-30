[API](../README.md) / SqlRaw

# Class: SqlRaw

Defined in: [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts)

Raw SQL string that bypasses parameterization.
Created via `sql.raw()`. Only usable inside `sql` tagged templates.

## Constructors

### constructor

```ts
new SqlRaw(value: string): SqlRaw;
```

Defined in: [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `value` | `string` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="_tag"></a> `_tag` (readonly) | `"SqlRaw"` |  | [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts) |
| <a id="sql_part"></a> `[SQL_PART]` (readonly) | `true` |  | [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts) |
| <a id="value"></a> `value` (readonly) | `string` |  | [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts) |

## Methods

### toString()

```ts
toString(): string;
```

Defined in: [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts)

#### Returns

`string`


<!--@embedoc:api_examples name="SqlRaw"-->
<!-- no example -->
<!--@embedoc:end-->
