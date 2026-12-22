[API](../README.md) / SelectOptions

# Interface: SelectOptions

Defined in: [types.ts:160](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L160)

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="order"></a> `order?` | `import('./Column').OrderSpec \| string` | Order by clause. Accepts OrderSpec (Column.asc()/desc()) or raw string. | [types.ts:162](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L162) |
| <a id="limit"></a> `limit?` | `number` |  | [types.ts:163](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L163) |
| <a id="offset"></a> `offset?` | `number` |  | [types.ts:164](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L164) |
| <a id="select"></a> `select?` | `string` |  | [types.ts:165](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L165) |
| <a id="group"></a> `group?` | `string` |  | [types.ts:166](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L166) |
| <a id="tablename"></a> `tableName?` | `string` |  | [types.ts:167](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L167) |
| <a id="append"></a> `append?` | `string` |  | [types.ts:168](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L168) |
| <a id="forupdate"></a> `forUpdate?` | `boolean` | Lock the selected rows EXCLUSIVELY (` FOR UPDATE`). Mutually exclusive with `forShare`. | [types.ts:170](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L170) |
| <a id="forshare"></a> `forShare?` | `boolean` | Lock the selected rows for SHARE (` FOR SHARE`): concurrent readers may take the same shared lock, writers block until this transaction ends. The read-side twin of `forUpdate` (and mutually exclusive with it). PostgreSQL / MySQL only — SQLite parses no locking clause. | [types.ts:176](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L176) |
| <a id="join"></a> `join?` | `string` | JOIN clause to add to the query. Can include parameters using ? placeholders.<br><br>**Example** join: 'JOIN unnest(?::int[]) AS _keys(id) ON t.id = _keys.id' | [types.ts:183](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L183) |
| <a id="joinparams"></a> `joinParams?` | `unknown[]` | Parameters for the JOIN clause (prepended to condition params). | [types.ts:187](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L187) |
| <a id="cte"></a> `cte?` | `{ name: string;`[`sql`](../functions/sql.md)`: string; params: unknown[]; }` | CTE (Common Table Expression) to prepend to the query. Used for window functions like ROW_NUMBER() or complex subqueries. The SQL should use ? placeholders for parameters.<br><br>**Example** cte: { name: 'ranked', sql: 'SELECT *, ROW_NUMBER() OVER (PARTITION BY user_id) AS _rn FROM posts WHERE user_id IN (?, ?)', params: [1, 2] } | [types.ts:199](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L199) |

