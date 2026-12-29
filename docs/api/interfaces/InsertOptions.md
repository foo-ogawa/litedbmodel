[API](../README.md) / InsertOptions

# Interface: InsertOptions\<Model\>

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

Insert options with type-safe column references.

## Type Parameters

| Type Parameter | Description |
| ------ | ------ |
| `Model = unknown` | The model class for type-safe column constraints |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="tablename"></a> `tableName?` | `string` |  | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="returning"></a> `returning?` | `boolean` | If true, return PkeyResult with affected primary keys. If false (default), return null for better performance. | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="conflict"></a> `conflict?` | `string` | **Deprecated** Use onConflict instead | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="onconflict"></a> `onConflict?` | [`Column`](../interfaces/Column.md)`<unknown, Model> \|`[`Column`](../interfaces/Column.md)`<unknown, Model>[]` | Columns for ON CONFLICT clause (unique constraint columns). Must be Column symbols from the same model for type safety. | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="onconflictupdate"></a> `onConflictUpdate?` | `'all' \|`[`Column`](../interfaces/Column.md)`<unknown, Model>[]` | Columns to update on conflict. Can be: - 'all': Update all inserted columns - Array of Column symbols from the same model | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="onconflictignore"></a> `onConflictIgnore?` | `boolean` | If true, ignore the insert on conflict (DO NOTHING). Cannot be used with onConflictUpdate. | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |


<!--@embedoc:api_examples name="InsertOptions"-->
<!-- no example -->
<!--@embedoc:end-->
