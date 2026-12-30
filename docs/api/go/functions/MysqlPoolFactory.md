[API](../README.md) / MysqlPoolFactory

# Function: MysqlPoolFactory()

```go
func MysqlPoolFactory() PoolFactory
```

Defined in: [pool_factory.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/pool_factory.go)

MysqlPoolFactory is a [PoolFactory] for MySQL (the RETURNING-emulating "mysql-scp" connector): opens
a *sql.DB from a [ResolvedConnectionConfig] ([mysqlConfig]) and applies the pool SIZING
(MaxOpenConns = MaxPool) + idle timeout AT CONSTRUCTION (the config is the sole source of the cap).
Returns the owned-connection [connPool] adapter (checkouts bounded by ConnectTimeoutMillis — the checkout
context reaches the handshake through the connector) + a closer. Mirrors the TS mysqlPoolFactory
(mysql2 has no min idle floor; neither has database/sql — see [ConnectionConfig.MinPool]).

## Returns

[`PoolFactory`](../README.md#poolfactory)

