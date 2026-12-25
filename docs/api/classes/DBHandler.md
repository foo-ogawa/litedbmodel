[API](../README.md) / DBHandler

# Class: DBHandler

Defined in: [DBHandler.ts:148](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/DBHandler.ts#L148)

Database handler - wraps a driver and provides a unified interface.

## Example

```typescript
// PostgreSQL
const handler = new DBHandler({ host: 'localhost', port: 5432, database: 'mydb', ... });

// SQLite
const handler = new DBHandler({ database: './mydb.sqlite', driver: 'sqlite' });

const result = await handler.execute('SELECT * FROM users WHERE id = $1', [1]);
```

## Constructors

### constructor

```ts
new DBHandler(config: DBConfig, options?: DBHandlerOptions): DBHandler;
```

Defined in: [DBHandler.ts:154](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/DBHandler.ts#L154)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `config` | [`DBConfig`](../interfaces/DBConfig.md) |
| `options?` | `DBHandlerOptions` |

## Methods

### getDriverType()

```ts
getDriverType(): 'postgres' | 'sqlite' | 'mysql';
```

Defined in: [DBHandler.ts:172](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/DBHandler.ts#L172)

Get the driver type

#### Returns

`'postgres' | 'sqlite' | 'mysql'`

***

### getLogger()

```ts
getLogger(): Logger;
```

Defined in: [DBHandler.ts:179](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/DBHandler.ts#L179)

Get the logger

#### Returns

`Logger`

***

### getDriver()

```ts
getDriver(): DBDriver;
```

Defined in: [DBHandler.ts:186](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/DBHandler.ts#L186)

Get the underlying driver

#### Returns

`DBDriver`

***

### execute()

```ts
execute(sql: string, params?: unknown[]): Promise<QueryResult>;
```

Defined in: [DBHandler.ts:193](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/DBHandler.ts#L193)

Execute a SQL query

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `string` |  |
| `params?` | `unknown[]` | **Default** `[]` |

#### Returns

`Promise<QueryResult>`

***

### executeWrite()

```ts
executeWrite(sql: string, params?: unknown[]): Promise<QueryResult>;
```

Defined in: [DBHandler.ts:203](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/DBHandler.ts#L203)

Execute a write query (INSERT/UPDATE/DELETE)

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `string` |  |
| `params?` | `unknown[]` | **Default** `[]` |

#### Returns

`Promise<QueryResult>`

***

### executeOnWriter()

```ts
executeOnWriter(sql: string, params?: unknown[], isRead?: boolean): Promise<QueryResult>;
```

Defined in: [DBHandler.ts:215](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/DBHandler.ts#L215)

Execute a query on writer pool (for withWriter context). `isRead` is true for a read-only statement
routed to the writer: it runs through the driver's `execute`, which decides whether it may be re-sent
after a connection error; any other statement runs through `executeWrite` and is never re-sent.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `string` |  |
| `params?` | `unknown[]` | **Default** `[]` |
| `isRead?` | `boolean` | **Default** `false` |

#### Returns

`Promise<QueryResult>`

***

### hasWriterPool()

```ts
hasWriterPool(): boolean;
```

Defined in: [DBHandler.ts:225](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/DBHandler.ts#L225)

Check if writer pool is configured

#### Returns

`boolean`

***

### getConnection()

```ts
getConnection(checkAttempts?: number): Promise<DBConnection>;
```

Defined in: [DBHandler.ts:235](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/DBHandler.ts#L235)

Get the connection a transaction runs on: inside a request that holds its connections, the request's
connection, held until release (on a driver that keeps request connections); else one from the pool.
`checkAttempts`: a retry after a connection error
takes only a connection that passed a `SELECT 1` probe, trying at most that many.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `checkAttempts?` | `number` |

#### Returns

`Promise<DBConnection>`

***

### withConnection()

```ts
withConnection(connection: DBConnection): DBHandler;
```

Defined in: [DBHandler.ts:244](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/DBHandler.ts#L244)

Create handler with specific connection (for transaction)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `connection` | `DBConnection` |

#### Returns

`DBHandler`

***

### close()

```ts
close(): Promise<void>;
```

Defined in: [DBHandler.ts:256](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/DBHandler.ts#L256)

Close all connections

#### Returns

`Promise<void>`

***

### setLogger()

```ts
setLogger(logger: Logger): void;
```

Defined in: [DBHandler.ts:263](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/DBHandler.ts#L263)

Set logger

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `logger` | `Logger` |

#### Returns

`void`

***

### getPool()

```ts
getPool(): unknown;
```

Defined in: [DBHandler.ts:272](https://github.com/foo-ogawa/litedbmodel/blob/v1.x/src/DBHandler.ts#L272)

> **Deprecated** Use driver-specific methods instead

Get the underlying PostgreSQL pool (for backward compatibility)

#### Returns

`unknown`

