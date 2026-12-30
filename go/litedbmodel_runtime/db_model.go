// The application-facing entry points: DBModel (startup configuration, transaction, withWriter) and
// Middleware (the scope of batch and worker code). They call the routing construction, the
// ExecutionContext, the connection scope and the transaction functions of this package; they hold no
// connection, scope or transaction logic of their own.

package litedbmodel_runtime

import (
	"context"
	"database/sql"
	"fmt"
	"reflect"
	"sync"
	"time"
)

// DBConfig is the database configuration of [DBModel.SetConfig] and [DBModel.CreateDBBase]. The fields
// are those of the TypeScript DBConfig (Mysql is its mysql2), plus MinPool and SearchPath. Timeout and
// QueryTimeout are in seconds. A field whose absence would change the result (Mysql settings on another
// driver) makes SetConfig fail; a field the driver has no use for (a SearchPath on SQLite, ...) is ignored. Text goes in UTF-8.
// @implements CONF-1
type DBConfig struct {
	// Driver is "postgres" (the default), "mysql" or "sqlite".
	Driver string
	// Host, Port, User and Password locate a server database; Database is its name, or the file of SQLite.
	Host     string
	Port     int
	Database string
	User     string
	Password string
	// Max is the maximum pool size (default 10).
	Max *int
	// Timeout is the seconds allowed for getting a connection, opening one or waiting for a free one
	// (absent ⇒ 30, 0 ⇒ no limit).
	Timeout *int
	// IdleTimeoutMillis is the milliseconds an unused connection stays open (default 10000).
	IdleTimeoutMillis *int
	// QueryTimeout is the seconds a statement may run. Unset or 0 ⇒ no time limit. On SQLite a read is interrupted up to
	// its first row and fails between rows after it: a long scan between two rows is not stopped until the next row.
	QueryTimeout *int
	// KeepAlive enables TCP keepalive; KeepAliveInitialDelayMillis is the delay before the first probe
	// (default 10000).
	KeepAlive                   *bool
	KeepAliveInitialDelayMillis *int
	// MinPool is the minimum of connections kept warm. database/sql keeps no minimum: it is accepted for
	// parity with the other languages and not applied.
	MinPool *int
	// SearchPath is the PostgreSQL search_path (ignored by the other drivers).
	SearchPath string
	// Mysql holds the TLS and public key settings of a MySQL connection. On another driver it makes SetConfig
	// fail: a TLS setting must not be dropped without notice.
	Mysql *MysqlOptions
	// Postgres holds the TLS settings of a PostgreSQL connection. On another driver, Postgres.SSL makes SetConfig
	// fail.
	Postgres *PostgresOptions
}

// DBConfigOptions are the options of [DBModel.SetConfig] and [DBModel.CreateDBBase]. A nil pointer takes
// the default.
// @implements CONF-1, RW-1, RW-2
type DBConfigOptions struct {
	// Connection is the name of the database [DBModel.CreateDBBase] registers: the name a model's
	// `connection` carries. SetConfig configures the default database and takes no name.
	Connection string
	// WriterConfig is the writer database of a reader/writer separation; DBConfig is then the reader. A field
	// WriterConfig leaves at its zero value is DBConfig's.
	WriterConfig *DBConfig
	// Logger receives the library's log messages: each SQL statement and its outcome (Debug), a failed
	// statement (Error). A *slog.Logger can be passed as it is. It is process-wide, set by SetConfig.
	Logger LogReceiver
}

// toConnectionConfig maps a DBConfig onto the pool layer's ConnectionConfig (seconds to milliseconds).
// @implements CONF-1
func toConnectionConfig(c DBConfig) ConnectionConfig {
	secondsToMillis := func(p *int) *int {
		if p == nil {
			return nil
		}
		v := *p * 1000
		return &v
	}
	// A max of 0 is 10 connections for PostgreSQL, and no limit for MySQL.
	maxPool := c.Max
	if maxPool != nil && *maxPool == 0 && c.Driver != "mysql" {
		maxPool = nil
	}
	charset := ""
	if c.Driver == "" || c.Driver == "postgres" {
		charset = "UTF8" // whatever the database sets
	}
	return ConnectionConfig{
		Driver: c.Driver, Host: c.Host, Port: c.Port, Database: c.Database, User: c.User, Password: c.Password,
		QueryTimeout: secondsToMillis(c.QueryTimeout), KeepAlive: c.KeepAlive,
		KeepAliveInitialDelayMillis: c.KeepAliveInitialDelayMillis, MinPool: c.MinPool, MaxPool: maxPool,
		ConnectTimeoutMillis: secondsToMillis(c.Timeout), IdleTimeoutMillis: c.IdleTimeoutMillis,
		SearchPath: c.SearchPath, Charset: charset, Mysql: c.Mysql, Postgres: c.Postgres,
	}
}

// @implements CONF-8
func configFailure(msg string) error {
	return &SqlFailure{Kind: KindDriverError, Policy: "fail", Msg: "litedbmodel: " + msg}
}

// @implements API-1
type dbModel struct{}

// DBModel is the entry point of the application code: [DBModel.SetConfig] once at startup, then the
// generated functions called with the request's context, and [DBModel.Transaction] / [DBModel.WithWriter]
// around the ones that must share a transaction or read from the writer.
//
// SQL runs inside a connection scope: one connection per pool for a unit of work, opened by the first
// statement that needs it and returned when the scope ends. Outside a scope a statement fails with
// [SqlOutsideScopeError]. A call with the context of a net/http request runs in that request's scope, which
// ends with the context; [Middleware.Run] gives a batch or a queue worker its scope; a transaction called
// outside a scope is a scope of its own.
//
// In a scope, statements run one at a time. SQL of a database that the scope issues while a transaction of
// it runs belongs to that transaction, and a second transaction waits for the first. Once a database has
// used its writer, the scope reads it from the writer until it ends.
// @implements API-1, REQ-1, REQ-2
var DBModel dbModel

// dbEntry is one configured database: its pools, its dialect, and the closer of its pools.
// @implements CONF-1
type dbEntry struct {
	pair    readerWriterPools
	dialect string
	close   PoolCloser
}

// dbModelState is the whole configuration of the process: the databases by name (the default one under
// "default"), the routing over them, and the dialect their statements render for.
// @implements CONF-1, CONF-1-1
type dbModelState struct {
	dbs     map[string]*dbEntry
	routing RoutingConfig
	dialect string
	close   func() error
}

// @implements CONF-1, CONF-1-1
var (
	dbModelMu  sync.RWMutex
	dbModelCur *dbModelState
)

// newDBModelState puts dbs behind one registry. A statement renders for the dialect of the database it runs
// on (RoutingConfig.dialects), so the databases may have different drivers; the default database's dialect
// is the one of the binding.
// @implements CONF-1
func newDBModelState(dbs map[string]*dbEntry) *dbModelState {
	pairs := make(map[string]readerWriterPools, len(dbs))
	dialects := make(map[string]string, len(dbs))
	for name, e := range dbs {
		pairs[name] = e.pair
		dialects[name] = e.dialect
	}
	dialect := dialects[defaultConnection]
	closers := make([]PoolCloser, 0, len(dbs))
	for _, e := range dbs {
		closers = append(closers, e.close)
	}
	return &dbModelState{
		dbs:     dbs,
		routing: RoutingConfig{registry: newConnectionRegistry(pairs), dialects: dialects},
		dialect: dialect,
		close:   func() error { return closeRouting(closers) },
	}
}

// writerConfigOf is the writer's config: each field writer leaves at its zero value, and a QueryTimeout of 0, is config's.
// @implements CONF-8
func writerConfigOf(config, writer DBConfig) DBConfig {
	if writer.QueryTimeout != nil && *writer.QueryTimeout == 0 {
		writer.QueryTimeout = nil
	}
	fields, base := reflect.ValueOf(&writer).Elem(), reflect.ValueOf(config)
	for i := range fields.NumField() {
		if fields.Field(i).IsZero() {
			fields.Field(i).Set(base.Field(i))
		}
	}
	return writer
}

// buildDB builds the pools of one database from its configuration.
// @implements CONF-1
func buildDB(config DBConfig, options DBConfigOptions) (*dbEntry, error) {
	dialect := config.Driver
	if dialect == "" {
		dialect = "postgres"
	}
	factory, err := poolFactoryFor(dialect)
	if err != nil {
		return nil, err
	}
	conn := toConnectionConfig(config)
	conn.Driver = dialect
	// The writer is a setup of its own, so that BuildRoutingConfig looks at both before it opens either.
	setups := []ConnectionSetup{{Config: conn, PoolFactory: factory}}
	if options.WriterConfig != nil {
		wc := writerConfigOf(config, *options.WriterConfig)
		if wc.Driver == "" {
			wc.Driver = dialect // an omitted driver is the reader's
		} else if wc.Driver != dialect {
			return nil, configFailure("WriterConfig has another driver than the reader's")
		}
		writer := toConnectionConfig(wc)
		writer.Driver = dialect
		setups = append(setups, ConnectionSetup{Name: "writer", Config: writer,
			PoolFactory: func(resolved ResolvedConnectionConfig, _ string) (BuiltPool, error) {
				return factory(resolved, "writer")
			}})
	}
	built, err := BuildRoutingConfig(setups)
	if err != nil {
		return nil, err
	}
	pair, _ := built.Routing.registry.PairFor("")
	if options.WriterConfig != nil {
		writerPair, _ := built.Routing.registry.PairFor("writer")
		pair = readerWriterPair(pair.Reader, writerPair.Writer)
	}
	return &dbEntry{pair: pair, dialect: dialect, close: built.Close}, nil
}

// SetConfig configures the default database for the whole process: it builds the pools and routing from
// config and options alone — nothing of an earlier call stays (the writer, the pools);
// the earlier pools are closed. Databases registered with [DBModel.CreateDBBase] are kept. The dialect
// follows config.Driver ("postgres", "mysql" or "sqlite"; empty means "postgres").
// @implements CONF-1, CONF-1-1
func (dbModel) SetConfig(config DBConfig, options DBConfigOptions) error {
	if err := replaceDB(defaultConnection, config, options); err != nil {
		return err
	}
	setLogger(options.Logger)
	return nil
}

// replaceDB builds the database name and registers it in place of the one of that name.
// @implements CONF-1, CONF-1-1
func replaceDB(name string, config DBConfig, options DBConfigOptions) error {
	entry, err := buildDB(config, options)
	if err != nil {
		return err
	}
	dbModelMu.Lock()
	defer dbModelMu.Unlock()
	dbs := map[string]*dbEntry{}
	var old *dbEntry
	if dbModelCur != nil {
		for k, v := range dbModelCur.dbs {
			dbs[k] = v
		}
		old = dbs[name]
	}
	dbs[name] = entry
	dbModelCur = newDBModelState(dbs)
	if old != nil {
		_ = old.close()
	}
	return nil
}

// CloseAllPools closes the pools of every database of [DBModel.SetConfig] and [DBModel.CreateDBBase] and
// forgets the configuration: a statement after it fails with "no database configured" until SetConfig or
// CreateDBBase configures a database again. A connection a request scope still holds is closed when the scope
// returns it. The pools of [BuildRoutingConfig] are closed by their own [BuiltRouting.Close], and a *sql.DB
// the application opened stays open. It returns the first failure, after trying every pool.
// @implements CONF-4, CONF-4-01
func CloseAllPools() error {
	dbModelMu.Lock()
	cur := dbModelCur
	dbModelCur = nil
	dbModelMu.Unlock()
	if cur == nil {
		return nil
	}
	return cur.close()
}

// @implements CONF-1
func poolFactoryFor(dialect string) (PoolFactory, error) {
	switch dialect {
	case "postgres":
		return PgPoolFactory(), nil
	case "mysql":
		return MysqlPoolFactory(), nil
	case "sqlite":
		return sqlitePoolFactory, nil
	}
	return nil, &SqlFailure{Kind: KindDriverError, Policy: "fail", Msg: "litedbmodel: unknown driver " + dialect}
}

// sqlitePoolFactory opens the database file named by config.Database. A database in memory is in its connection, and another
// one would have a database of its own: it has one connection, which a request waits for, and which is never closed for being idle.
// @implements CONF-1, CONF-11, TX-12
func sqlitePoolFactory(config ResolvedConnectionConfig, _ string) (BuiltPool, error) {
	if config.Database == ":memory:" {
		config.MaxPool, config.IdleTimeoutMillis = 1, 0
	}
	db, err := openSqlite(config.Database, SqliteOptions{MaxOpenConns: config.MaxPool}, time.Duration(config.QueryTimeout)*time.Millisecond)
	if err != nil {
		return BuiltPool{}, mapSqliteError(err)
	}
	db.SetConnMaxIdleTime(time.Duration(config.IdleTimeoutMillis) * time.Millisecond)
	return BuiltPool{Pool: NewSQLDBPool(db, config.ConnectTimeoutMillis), Close: db.Close}, nil
}

// DBBase is a database registered under a name with [DBModel.CreateDBBase]: the one the models whose
// `connection` carries that name use.
// @implements MDB-1, GEN-6
type DBBase struct {
	name string
}

// CreateDBBase registers a second database under options.Connection and returns its base. The name is the
// `connection` of the models that live in it; a statement naming one that is not registered fails, with the
// registered names listed.
// @implements MDB-1, GEN-6
func (dbModel) CreateDBBase(config DBConfig, options DBConfigOptions) (*DBBase, error) {
	if options.Connection == "" || options.Connection == defaultConnection {
		return nil, configFailure("CreateDBBase needs options.Connection, a name other than \"default\" (SetConfig configures the default database)")
	}
	if err := replaceDB(options.Connection, config, options); err != nil {
		return nil, err
	}
	return &DBBase{name: options.Connection}, nil
}

// Transaction is [DBModel.Transaction] on this database.
// @implements MDB-1, GEN-6
func (b *DBBase) Transaction(ctx context.Context, fn func(txCtx context.Context) error, options ...TransactionOptions) error {
	return DBModel.TransactionOn(ctx, b.name, fn, options...)
}

// Execute is [DBModel.Execute] on this database.
// @implements MDB-1, RAW-2
func (b *DBBase) Execute(ctx context.Context, sql string, params []any) (RawResult, error) {
	return executeRaw(ctx, b.name, sql, params)
}

// Query is [DBModel.Query] on this database.
// @implements MDB-1, RAW-1
func (b *DBBase) Query(ctx context.Context, sql string, params []any) ([]map[string]any, error) {
	return queryRaw(ctx, b.name, sql, params)
}

// InTransaction is [DBModel.InTransaction] of this database.
// @implements MDB-1, TX-10
func (b *DBBase) InTransaction(ctx context.Context) bool { return inTransaction(ctx, b.name) }

// WithWriter is [DBModel.WithWriter] for this database's reads.
// @implements MDB-1, GEN-6
func (b *DBBase) WithWriter(ctx context.Context, fn func(ctx context.Context) error) error {
	_, err := withWriter(ctx, b.name, func(ctx context.Context) (struct{}, error) {
		return struct{}{}, fn(ctx)
	})
	return err
}

// dbModelExec is the ExecutionContext of a call that carries no bound one: built from the
// [DBModel.SetConfig] configuration over the call's context, so a net/http request's context (or the
// context of [Middleware.Run]) gives it its connection scope.
// @implements REQ-1, REQ-2
func dbModelExec(goCtx context.Context) (leafBinding, bool) {
	dbModelMu.RLock()
	cur := dbModelCur
	dbModelMu.RUnlock()
	if cur == nil {
		return leafBinding{}, false
	}
	scope := requestScopeFor(goCtx)
	if scope != nil {
		if held := scope.exec.Load(); held != nil && held.state == cur && held.goCtx == goCtx {
			return held.binding, true
		}
	}
	binding := leafBinding{exec: ContextForRoutingCtx(goCtx, cur.routing), dialect: cur.dialect}
	if scope != nil && reflect.TypeOf(goCtx).Comparable() {
		scope.exec.Store(&scopeExec{goCtx: goCtx, state: cur, binding: binding})
	}
	return binding, true
}

// scopeExec is what [dbModelExec] built for one Go context of a scope: the statements a request issues with it share
// one ExecutionContext.
// @implements REQ-2
type scopeExec struct {
	goCtx   context.Context
	state   *dbModelState
	binding leafBinding
}

// Transaction runs fn in one transaction: every SQL of the same database that fn issues with the context it
// is handed belongs to it. Start from [DefaultTransactionOptions] to pass options.
// @implements TX-10, API-1
func (m dbModel) Transaction(ctx context.Context, fn func(txCtx context.Context) error, options ...TransactionOptions) error {
	return m.TransactionOn(ctx, "", fn, options...)
}

// InTransaction reports whether ctx is that of a transaction of the default database: the one the fn of a [DBModel.Transaction]
// is handed, or one derived from it. A transaction the application began on its driver does not count, nor does one of
// another database. It never fails: outside a request, and before [DBModel.SetConfig], it is false.
// @implements TX-10
func (dbModel) InTransaction(ctx context.Context) bool { return inTransaction(ctx, "") }

func inTransaction(ctx context.Context, db string) bool {
	bound, ok := ctx.Value(leafBindingKey{}).(leafBinding)
	return ok && bound.exec.transactionOf(db) != nil
}

// TransactionOn is [DBModel.Transaction] on the connection named db ("" ⇒ the default connection).
// @implements GEN-6, TX-10
func (dbModel) TransactionOn(ctx context.Context, db string, fn func(txCtx context.Context) error, options ...TransactionOptions) error {
	opts := DefaultTransactionOptions()
	if len(options) > 0 {
		opts = options[0]
	}
	_, err := transactionOn(ctx, db, opts, func(txCtx context.Context) (struct{}, error) {
		return struct{}{}, fn(txCtx)
	})
	return err
}

// Pool is the pool the reads of the default database take their connections from, which its writes share unless a writer is
// configured. litedbmodel closes it.
// @implements CONF-14
func (dbModel) Pool(ctx context.Context) (*sql.DB, error) {
	return poolOf(ctx, "")
}

// Pool is [DBModel.Pool] of this database.
// @implements CONF-14, MDB-1
func (b *DBBase) Pool(ctx context.Context) (*sql.DB, error) {
	return poolOf(ctx, b.name)
}

func poolOf(ctx context.Context, db string) (*sql.DB, error) {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		return nil, err
	}
	if bound.exec.routing == nil {
		return nil, configFailure("Pool: configure the database with DBModel.SetConfig")
	}
	pair, err := bound.exec.routing.registry.PairFor(db)
	if err != nil {
		return nil, err
	}
	pool, ok := pair.Reader.(*SQLDBPool)
	if !ok {
		return nil, configFailure("Pool: the connections of this database come from no *sql.DB")
	}
	return pool.db, nil
}

// transactionOn is the body of [DBModel.TransactionOn] for a fn that yields a value: [Transaction] on the
// ExecutionContext ctx carries, opened on the connection named db.
// @implements GEN-6, TX-10
func transactionOn[R any](ctx context.Context, db string, options TransactionOptions, fn func(txCtx context.Context) (R, error)) (R, error) {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		var zero R
		return zero, err
	}
	exec := bound.exec
	if db != "" || exec.pinned != nil {
		exec = exec.WithConnectionName(db)
	}
	return Transaction(exec, leafBinding{exec: exec, dialect: bound.dialect}.dialectOf(db), options, func(txExec *ExecutionContext) (R, error) {
		return fn(bindLeaf(ctx, leafBinding{exec: txExec, dialect: bound.dialect}))
	})
}

// Execute runs a statement written by hand on the default database, and returns its rows and its row count. Its values are
// written ?, or $1 on PostgreSQL. In a transaction it is part of it; outside one it runs as well, a write too. A statement
// that may write goes to the writer.
// @implements RAW-2, TX-9-1
func (dbModel) Execute(ctx context.Context, sql string, params []any) (RawResult, error) {
	return executeRaw(ctx, "", sql, params)
}

// Query is the rows of [DBModel.Execute], run inside the hooks of [MethodQuery].
// @implements RAW-1
func (dbModel) Query(ctx context.Context, sql string, params []any) ([]map[string]any, error) {
	return queryRaw(ctx, "", sql, params)
}

// WithWriter runs fn with every read of the default database that fn issues going to its writer
// (read-your-writes); the reads of the other databases keep their own routing. A write inside it is rejected.
// @implements RW-3
func (dbModel) WithWriter(ctx context.Context, fn func(ctx context.Context) error) error {
	_, err := withWriter(ctx, "", func(ctx context.Context) (struct{}, error) {
		return struct{}{}, fn(ctx)
	})
	return err
}

// withWriter is the body of [DBModel.WithWriter] for a fn that yields a value, on the database named db
// ("" ⇒ the default).
// @implements RW-3
func withWriter[R any](ctx context.Context, db string, fn func(ctx context.Context) (R, error)) (R, error) {
	bound, err := leafBindingOf(ctx)
	if err != nil {
		var zero R
		return zero, err
	}
	exec := bound.exec
	if exec.scope == nil {
		exec = exec.withScope()
		defer exec.closeScope()
	}
	return fn(bindLeaf(ctx, leafBinding{exec: exec.withWriterOf(db), dialect: bound.dialect}))
}

// @implements REQ-4
type runScopeKey struct{}

// @implements REQ-1
type middleware struct{}

// Middleware gives the code that has no request — a batch job, a queue worker — its connection scope.
// @implements REQ-1, API-1
var Middleware middleware

// Run calls fn with a context that carries one connection scope for the whole call: one connection per pool,
// returned when fn returns. Inside a scope that already exists (a net/http request's) it joins it.
// @implements REQ-1, REQ-4
func (middleware) Run(ctx context.Context, fn func(ctx context.Context) error) (err error) {
	if requestScopeFor(ctx) != nil {
		return fn(ctx)
	}
	s := newConnScope()
	defer func() { // also when fn panics: its connections go back to their pools
		if cerr := s.close(); err == nil {
			err = cerr
		}
	}()
	return fn(context.WithValue(ctx, runScopeKey{}, s))
}

// LogReceiver receives the library's log messages; pass one as [DBConfigOptions].Logger. A *slog.Logger
// satisfies it as it is.
// @implements CONF-3-1
type LogReceiver interface {
	Debug(msg string, args ...any)
	Info(msg string, args ...any)
	Warn(msg string, args ...any)
	Error(msg string, args ...any)
}

// @implements CONF-3
var (
	dbModelUnlog func()
	dbModelLog   LogReceiver
)

// logReleaseFailure reports a connection the scope of a request could not give back (nobody is left to receive
// the error): to the logger of SetConfig, if there is one.
// @implements CONF-3
func logReleaseFailure(err error) {
	dbModelMu.RLock()
	l := dbModelLog
	dbModelMu.RUnlock()
	if l != nil {
		l.Error("Failed to release the acquired connection", "error", err)
	}
}

// logMiddleware reports every SQL statement to l: the statement and its parameters, then how long it took,
// or the error that failed it.
// @implements CONF-3
func logMiddleware(l LogReceiver) *MiddlewareHandle {
	return NewMiddleware(MiddlewareConfig{
		Execute: func(_ any, next ExecNext, sql string, args []any) (any, error) {
			l.Debug("SQL: "+sql, "params", args)
			start := time.Now()
			out, err := next(sql, args)
			if err != nil {
				l.Error("Query failed: "+sql, "error", err)
				return out, err
			}
			l.Debug(fmt.Sprintf("Query completed in %dms", time.Since(start).Milliseconds()))
			return out, nil
		},
	})
}

// setLogger makes l (nil ⇒ none) the logger of the process, in place of the one before.
// @implements CONF-3
func setLogger(l LogReceiver) {
	dbModelMu.Lock()
	defer dbModelMu.Unlock()
	dbModelLog = l
	if dbModelUnlog != nil {
		dbModelUnlog()
		dbModelUnlog = nil
	}
	if l != nil {
		logging := logMiddleware(l).Descriptor()
		logging.kept = true
		dbModelUnlog = globalRegistry.register(logging)
	}
}
