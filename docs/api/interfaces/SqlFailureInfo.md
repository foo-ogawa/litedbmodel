[API](../README.md) / SqlFailureInfo

# Interface: SqlFailureInfo

Defined in: [scp/errors.ts:104](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/errors.ts#L104)

What the database answered a statement with, classified the same way for every database.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="kind"></a> `kind` (readonly) | `SqlFailureKind` |  | [scp/errors.ts:105](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/errors.ts#L105) |
| <a id="constraint"></a> `constraint?` (readonly) | `SqlConstraint` | Absent when no constraint was broken, or one of another sort. | [scp/errors.ts:107](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/errors.ts#L107) |
| <a id="code"></a> `code` (readonly) | `string` | PostgreSQL's SQLSTATE, MySQL's error number, or SQLite's `SQLITE_*` name. Empty for an error of this package. | [scp/errors.ts:109](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/errors.ts#L109) |
| <a id="cause"></a> `cause` (readonly) | `Error` | The driver's own error, or that of this package. | [scp/errors.ts:111](https://github.com/foo-ogawa/litedbmodel/blob/main/src/scp/errors.ts#L111) |

