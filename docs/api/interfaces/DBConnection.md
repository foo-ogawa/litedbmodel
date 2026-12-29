[API](../README.md) / DBConnection

# Interface: DBConnection

Defined in: [drivers/types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/drivers/types.ts)

A database connection.
One connection, as `acquireConnection()` returns it and `transaction()` takes it as `connection`.

## Extends

- `TransactionConnection`

## Methods

### query()

```ts
query(sql: string, params?: unknown[], keys?: MysqlKeys, exact?: boolean): Promise<QueryResult>;
```

Defined in: [drivers/types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/drivers/types.ts)

Execute a query on this connection. `keys`: on MySQL, what gives the primary keys of the rows it writes (`import('../scp/exec-context').StatementIntent.keys`). `exact`: for one who knows the type of each column. On SQLite an integer is a `bigint`; without it, a `number`, or its digits when a `number` does not hold it. On PostgreSQL and MySQL a JSON document is its text; without it, its value.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `string` |
| `params?` | `unknown[]` |
| `keys?` | `MysqlKeys` |
| `exact?` | `boolean` |

#### Returns

`Promise<QueryResult>`

***

### release()

```ts
release(error?: Error | boolean): void;
```

Defined in: [drivers/types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/drivers/types.ts)

Release this connection back to the pool.
When an error is passed, the connection is destroyed instead of
being returned to the pool (prevents dirty-state reuse).

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `error?` | `Error \| boolean` |

#### Returns

`void`


<!--@embedoc:api_examples name="DBConnection"-->
<!-- no example -->
<!--@embedoc:end-->
