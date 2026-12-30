[API](../README.md) / SqlRef

# Class: SqlRef

Defined in: [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts)

Table-qualified column reference (e.g., `users.id`).
Created via `sql.ref()`. Only usable inside `sql` tagged templates.

## Constructors

### constructor

```ts
new SqlRef(column: { tableName: string; columnName: string }): SqlRef;
```

Defined in: [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `column` | `{ tableName: string; columnName: string }` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="_tag"></a> `_tag` (readonly) | `"SqlRef"` |  | [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts) |
| <a id="sql_part"></a> `[SQL_PART]` (readonly) | `true` |  | [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts) |
| <a id="tablename"></a> `tableName` (readonly) | `string` |  | [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts) |
| <a id="columnname"></a> `columnName` (readonly) | `string` |  | [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts) |
| <a id="referred"></a> `[REFERRED]` (readonly) | `unknown` |  | [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts) |

## Methods

### toString()

```ts
toString(): string;
```

Defined in: [SqlFragment.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/SqlFragment.ts)

#### Returns

`string`


<!--@embedoc:api_examples name="SqlRef"-->
<!-- no example -->
<!--@embedoc:end-->
