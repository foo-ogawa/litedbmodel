[API](../README.md) / SelectOptions

# Interface: SelectOptions

Defined in: [types.ts:147](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L147)

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="order"></a> `order?` | `import('./Column').OrderSpec \| string` | Order by clause. Accepts OrderSpec (Column.asc()/desc()) or raw string. | [types.ts:149](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L149) |
| <a id="limit"></a> `limit?` | `number` |  | [types.ts:150](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L150) |
| <a id="offset"></a> `offset?` | `number` |  | [types.ts:151](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L151) |
| <a id="select"></a> `select?` | `string` |  | [types.ts:152](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L152) |
| <a id="group"></a> `group?` | `string` |  | [types.ts:153](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L153) |
| <a id="tablename"></a> `tableName?` | `string` |  | [types.ts:154](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L154) |
| <a id="append"></a> `append?` | `string` |  | [types.ts:155](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L155) |
| <a id="forupdate"></a> `forUpdate?` | `boolean` |  | [types.ts:156](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L156) |
| <a id="join"></a> `join?` | `string` | JOIN clause to add to the query. Can include parameters using ? placeholders.<br><br>**Example** join: 'JOIN unnest(?::int[]) AS _keys(id) ON t.id = _keys.id' | [types.ts:163](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L163) |
| <a id="joinparams"></a> `joinParams?` | `unknown[]` | Parameters for the JOIN clause (prepended to condition params). | [types.ts:167](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L167) |
| <a id="cte"></a> `cte?` | `{ name: string;`[`sql`](../functions/sql.md)`: string; params: unknown[]; }` | CTE (Common Table Expression) to prepend to the query. Used for window functions like ROW_NUMBER() or complex subqueries. The SQL should use ? placeholders for parameters.<br><br>**Example** cte: { name: 'ranked', sql: 'SELECT *, ROW_NUMBER() OVER (PARTITION BY user_id) AS _rn FROM posts WHERE user_id IN (?, ?)', params: [1, 2] } | [types.ts:179](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/types.ts#L179) |

