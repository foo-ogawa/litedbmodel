[API](../README.md) / SqlRef

# Class: SqlRef

Defined in: [SqlFragment.ts:74](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/SqlFragment.ts#L74)

Table-qualified column reference (e.g., `users.id`).
Created via `sql.ref()`. Only usable inside `sql` tagged templates.

## Constructors

### constructor

```ts
new SqlRef(column: { tableName: string; columnName: string }): SqlRef;
```

Defined in: [SqlFragment.ts:80](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/SqlFragment.ts#L80)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `column` | `{ tableName: string; columnName: string }` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="_tag"></a> `_tag` (readonly) | `"SqlRef"` |  | [SqlFragment.ts:75](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/SqlFragment.ts#L75) |
| <a id="tablename"></a> `tableName` (readonly) | `string` |  | [SqlFragment.ts:76](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/SqlFragment.ts#L76) |
| <a id="columnname"></a> `columnName` (readonly) | `string` |  | [SqlFragment.ts:77](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/SqlFragment.ts#L77) |
| <a id="referred"></a> `[REFERRED]` (readonly) | `unknown` |  | [SqlFragment.ts:78](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/SqlFragment.ts#L78) |

## Methods

### toString()

```ts
toString(): string;
```

Defined in: [SqlFragment.ts:91](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/SqlFragment.ts#L91)

#### Returns

`string`

