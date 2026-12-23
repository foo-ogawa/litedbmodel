[API](../README.md) / InsertOptions

# Interface: InsertOptions\<Model\>

Defined in: [types.ts:218](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L218)

Insert options with type-safe column references.

## Type Parameters

| Type Parameter | Description |
| ------ | ------ |
| `Model = unknown` | The model class for type-safe column constraints |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="tablename"></a> `tableName?` | `string` |  | [types.ts:219](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L219) |
| <a id="returning"></a> `returning?` | `boolean` | If true, return PkeyResult with affected primary keys. If false (default), return null for better performance. | [types.ts:224](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L224) |
| <a id="conflict"></a> `conflict?` | `string` | **Deprecated** Use onConflict instead | [types.ts:226](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L226) |
| <a id="onconflict"></a> `onConflict?` | [`Column`](../interfaces/Column.md)`<unknown, Model> \|`[`Column`](../interfaces/Column.md)`<unknown, Model>[]` | Columns for ON CONFLICT clause (unique constraint columns). Must be Column symbols from the same model for type safety.<br><br>**Example** // Single column onConflict: User.email // Multiple columns (composite unique constraint) onConflict: [UserPref.user_id, UserPref.key] | [types.ts:236](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L236) |
| <a id="onconflictupdate"></a> `onConflictUpdate?` | `'all' \|`[`Column`](../interfaces/Column.md)`<unknown, Model>[]` | Columns to update on conflict. Can be: - 'all': Update all inserted columns - Array of Column symbols from the same model<br><br>**Example** // Update all columns onConflictUpdate: 'all' // Update specific columns onConflictUpdate: [User.name, User.updated_at] | [types.ts:248](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L248) |
| <a id="onconflictignore"></a> `onConflictIgnore?` | `boolean` | If true, ignore the insert on conflict (DO NOTHING). Cannot be used with onConflictUpdate. | [types.ts:253](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L253) |

