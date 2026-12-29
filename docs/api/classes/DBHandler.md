[API](../README.md) / DBHandler

# Class: DBHandler

Defined in: [DBHandler.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBHandler.ts)

Database handler - wraps a driver and provides a unified interface.

## Constructors

### constructor

```ts
new DBHandler(config: DBConfig, options?: DBHandlerOptions): DBHandler;
```

Defined in: [DBHandler.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBHandler.ts)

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

Defined in: [DBHandler.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBHandler.ts)

Get the driver type

#### Returns

`'postgres' | 'sqlite' | 'mysql'`

***

### getDriver()

```ts
getDriver(): DBDriver;
```

Defined in: [DBHandler.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBHandler.ts)

Get the underlying driver

#### Returns

`DBDriver`

***

### execute()

```ts
execute(sql: string, params?: unknown[], exact?: boolean): Promise<QueryResult>;
```

Defined in: [DBHandler.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBHandler.ts)

Execute a SQL query

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `string` |  |
| `params?` | `unknown[]` | **Default** `[]` |
| `exact?` | `boolean` | **Default** `false` |

#### Returns

`Promise<QueryResult>`

***

### hasWriterPool()

```ts
hasWriterPool(): boolean;
```

Defined in: [DBHandler.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBHandler.ts)

Check if writer pool is configured

#### Returns

`boolean`

***

### getConnection()

```ts
getConnection(checkAttempts?: number): Promise<DBConnection>;
```

Defined in: [DBHandler.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBHandler.ts)

Get the connection a transaction runs on: the current request's connection, held until release, on a
driver that keeps request connections; else one from the driver. `checkAttempts`: a retry after a connection error
takes only a connection that passed a `SELECT 1` probe, trying at most that many.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `checkAttempts?` | `number` |

#### Returns

`Promise<`[`DBConnection`](../interfaces/DBConnection.md)`>`

***

### close()

```ts
close(): Promise<void>;
```

Defined in: [DBHandler.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBHandler.ts)

Close all connections

#### Returns

`Promise<void>`

***

### setLogger()

```ts
setLogger(logger: Logger): void;
```

Defined in: [DBHandler.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/DBHandler.ts)

Set logger

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `logger` | [`Logger`](../interfaces/Logger.md) |

#### Returns

`void`


<!--@embedoc:api_examples name="DBHandler"-->
<!-- no example -->
<!--@embedoc:end-->
