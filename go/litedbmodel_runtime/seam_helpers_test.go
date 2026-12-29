package litedbmodel_runtime

import "context"

func readIntent() statementIntent { return statementIntent{Write: false} }

func writeIntent() statementIntent { return statementIntent{Write: true} }

func (m *middlewareChain) IsEmpty() bool {
	read, write := m.resolve()
	return len(read) == 0 && len(write) == 0
}

// contextForDB is a ctx of one database, with the middlewares registered for the process.
func contextForDB(db SQLDB) *ExecutionContext {
	return contextForDBWith(context.Background(), db, nil)
}

// contextForDBWith is a ctx of one database; with no middleware chain it has that of ctx.
func contextForDBWith(ctx context.Context, db SQLDB, middleware *middlewareChain) *ExecutionContext {
	if middleware == nil {
		middleware = registryChainFor(ctx)
	}
	return &ExecutionContext{ctx: ctx, db: db, middleware: middleware}
}

// contextForRouting is a ctx of the databases of routing; with no middleware chain it has that of the process.
func contextForRouting(routing RoutingConfig, middleware *middlewareChain) *ExecutionContext {
	if middleware == nil {
		middleware = registryChainFor(context.Background())
	}
	return &ExecutionContext{ctx: context.Background(), middleware: middleware, routing: &routing}
}

// singleDefaultRegistry is a registry of one database, whose reader is its writer.
func singleDefaultRegistry(pool connPool) *connectionRegistry {
	return newConnectionRegistry(map[string]readerWriterPools{defaultConnection: singlePoolPair(pool)})
}

// registryFromDefault starts a registry with the pools of the default database.
func registryFromDefault(pools readerWriterPools) *connectionRegistryBuilder {
	return newConnectionRegistryBuilder().Add(defaultConnection, pools)
}
