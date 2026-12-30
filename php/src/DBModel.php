<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * The application's entry points to litedbmodel, with the TypeScript `DBModel` names:
 *
 *   - {@see setConfig()} — once at startup: the database (and the optional writer) the generated functions
 *     run against. It applies to the whole process; a second call replaces it. The dialect comes from the
 *     `driver`.
 *   - {@see createDBBase()} — another named database ({@see DBBase}).
 *   - {@see transaction()} — run `$fn` in one transaction.
 *   - {@see withWriter()} — run `$fn` with its reads on the writer.
 *
 * A generated function (`$repo::findByEmail(...)`) needs nothing else: when it is not called inside
 * {@see Leaves::withTransport()}, it runs on the {@see setConfig()} configuration. A `cli` command wraps
 * its work in {@see Middleware::run()}.
 *
 * Responsibility: turn the TypeScript-shaped configuration into the routing setup ({@see \LiteDbModel\Runtime\setConfig()},
 * {@see routingContext()}) and call {@see routedTransaction()} / {@see withWriter()} on it. Non-responsibility:
 * connections, request scopes and transactions are the existing runtime's ({@see ConnectionScope},
 * {@see routedTransaction()}); this class holds none of them.
 */
// @implements API-1, CONF-1, RW-1
final class DBModel
{
    private static ?RoutingSetup $setup = null;
    /** @var array<string, RoutingSetup> the databases {@see createDBBase()} registered, by name; {@see setConfig()} keeps them */
    private static array $baseSetups = [];
    private static ?RoutingExecutionContext $ctx = null;
    private static string $dialect = 'postgres';
    /** @var (callable():void)|null removes the logger the previous {@see setConfig()} registered */
    private static $removeLogger = null;

    /**
     * Configure the database. A connection is opened at its first use: what only connecting tells (an unreachable
     * host, a wrong password) fails there, not here. `$config` keys (the TypeScript `DBConfig`): `driver` ('postgres' default |
     * 'mysql' | 'sqlite'), `host`, `port`, `database`, `user`, `password`, `timeout` (seconds; the wait for a
     * connection; on SQLite, how long a statement waits on a locked database — unset, PDO's 60 s),
     * `queryTimeout` (seconds; PostgreSQL and MySQL), `keepAlive`, `searchPath` (PostgreSQL),
     * `mysql` (the {@see MysqlOptions} parameters, with `ssl` as the
     * {@see MysqlSsl} ones; MySQL), `postgres` (the {@see PostgresOptions} parameters, with `ssl` as the
     * {@see PostgresSsl} ones; PostgreSQL). `max`, `minPool`, `maxPool`, `idleTimeoutMillis` and
     * `keepAliveInitialDelayMillis` are accepted and have no effect: a PHP process holds one `\PDO` per
     * connection and no pool.
     * `$options` keys (the TypeScript `DBConfigOptions`): `writerConfig` (a `$config` array for the writer; what it
     * leaves out is `$config`'s),
     * `logger` (a {@see LogReceiver}: an object with the PSR-3 methods `debug`, `info`, `warning`
     * and `error`; it receives each SQL statement at debug level and a failed statement at error level). The hard
     * limits are fixed by the declaration at generation time, not configured
     * here. A key that is not listed is ignored, except `mysql2`, the TypeScript name of `mysql`, which fails. `mysql`
     * or `postgres.ssl` on another driver, and a `writerConfig` of another driver than `$config`'s, fail before a connection opens.
     *
     * @param array<string,mixed> $config
     * @param array<string,mixed> $options
     */
    // @implements CONF-1, CONF-1-1, CONF-3, RW-1
    public static function setConfig(array $config, array $options = []): void
    {
        $reader = self::connectionConfig($config, 'setConfig config');
        $writer = isset($options['writerConfig']) ? self::connectionConfig(self::writerConfigOf($config, $options['writerConfig']), 'setConfig writerConfig', $reader->driver) : null;
        $logger = isset($options['logger']) ? self::checkLogger($options['logger']) : null;
        $setup = self::build($reader, $writer, null, $options);
        if (self::$setup !== null) {
            // The previous default database only: the databases of {@see createDBBase()} stay.
            self::closeDatabase(self::$setup, null);
        }
        foreach (self::$baseSetups as $name => $base) {
            $setup->routing->registry->register($name, $base->routing->registry->pairFor($name));
        }
        if (self::$removeLogger !== null) {
            (self::$removeLogger)();
            self::$removeLogger = null;
        }
        if ($logger !== null) {
            $logging = self::loggerMiddleware($logger)->descriptor();
            $logging->kept = true;
            self::$removeLogger = use_($logging);
        }
        self::$setup = $setup;
        self::$ctx = routingContext($setup->routing);
        self::$dialect = $reader->driver;
    }

    /**
     * Another named database next to the one {@see setConfig()} made: `$options['connection']` is its name
     * (the `connection` a generated function's statements carry). `$config` and `$options` are
     * {@see setConfig()}'s, except `logger` (the one logger is set by {@see setConfig()}). A name registered
     * twice is replaced. The database stays when {@see setConfig()} is called again. {@see setConfig()} comes first.
     *
     * @param array<string,mixed> $config
     * @param array<string,mixed> $options
     */
    // @implements MDB-1, GEN-6
    public static function createDBBase(array $config, array $options): DBBase
    {
        if (self::$setup === null) {
            throw new \LogicException('litedbmodel: DBModel::createDBBase needs the default database first — call DBModel::setConfig([...]) at startup');
        }
        $name = $options['connection'] ?? null;
        unset($options['connection']);
        if (!is_string($name) || $name === '') {
            throw new \InvalidArgumentException("DBModel::createDBBase: option 'connection' (the database's name) is required");
        }
        $reader = self::connectionConfig($config, 'createDBBase config');
        $writer = isset($options['writerConfig']) ? self::connectionConfig(self::writerConfigOf($config, $options['writerConfig']), 'createDBBase writerConfig', $reader->driver) : null;
        $setup = self::build($reader, $writer, $name, $options);
        if (isset(self::$baseSetups[$name])) {
            self::closeDatabase(self::$baseSetups[$name], $name);
        }
        self::$setup->routing->registry->register($name, $setup->routing->registry->pairFor($name));
        self::$baseSetups[$name] = $setup;
        return new DBBase($name);
    }

    /**
     * Close the connections of every database of {@see setConfig()} and {@see createDBBase()} and forget the
     * configuration: a statement after it fails as before {@see setConfig()}, until setConfig() configures
     * again. The logger stays until the next setConfig(). A persistent connection (`keepAlive`) is PHP's: it
     * stays open until the process ends.
     */
    // @implements CONF-4, CONF-4-01
    public static function closeAllPools(): void
    {
        if (self::$setup !== null) {
            self::closeDatabase(self::$setup, null);
        }
        foreach (self::$baseSetups as $name => $base) {
            self::closeDatabase($base, (string) $name);
        }
        self::$setup = null;
        self::$baseSetups = [];
        self::$ctx = null;
    }

    /** Let the scopes go of the connections of the database `$name` of `$setup` (the default when null), and close it. */
    // @implements CONF-1-1
    private static function closeDatabase(RoutingSetup $setup, ?string $name): void
    {
        $pair = $setup->routing->registry->pairFor($name);
        ConnectionScope::release($pair->reader);
        ConnectionScope::release($pair->writer);
        $setup->closeAllPools();
    }

    /**
     * The configured context and dialect, for {@see Leaves} when it is not inside
     * {@see Leaves::withTransport()}; null before {@see setConfig()}.
     *
     * @return array{0: ExecutionContext, 1: string}|null
     */
    // @implements CONF-1
    public static function configured(): ?array
    {
        return self::$ctx === null ? null : [self::$ctx, self::$dialect];
    }

    /**
     * Run `$fn` in one transaction and return its value. `$options` are the named arguments of
     * {@see TransactionOptions}: `isolation` (an {@see IsolationLevel}), `retryOnError`, `retryLimit`,
     * `retryDurationMs`, `rollbackOnly`; a name it does not have fails. `$db` names the connection the
     * transaction opens on (`null` ⇒ the default).
     *
     * @param callable():mixed $fn
     * @param array<string,mixed> $options
     */
    // @implements TX-10
    public static function transaction(callable $fn, array $options = [], ?string $db = null): mixed
    {
        [$ctx, $dialect] = Leaves::bound();
        $opts = $options === [] ? null : new TransactionOptions(...$options);
        return $ctx instanceof RoutingExecutionContext
            ? routedTransaction($ctx, $fn, $opts, $dialect, $db)
            : transaction($ctx, $fn, $opts, $dialect);
    }

    /**
     * Take the writer connection of the default database (`$db`: of the one it names) for the request scope, so that
     * connections are taken in the order of the calls. Give it to {@see transaction()} as the option `connection`, and end its
     * use with {@see AcquiredConnection::release()}.
     */
    // @implements TX-7-2, REQ-2
    public static function acquireConnection(?string $db = null): AcquiredConnection
    {
        [$ctx] = Leaves::bound();
        if (!$ctx instanceof RoutingExecutionContext) {
            throw new \LogicException('acquireConnection(): configure the database with DBModel::setConfig()');
        }
        return new AcquiredConnection($ctx->routing(), $db);
    }

    /**
     * The `\PDO` the reads of the default database (`$db`: of the one it names) run on, which its writes share unless a writer
     * is configured.
     */
    // @implements CONF-14
    public static function getPdo(?string $db = null): \PDO
    {
        [$ctx] = Leaves::bound();
        return $ctx instanceof RoutingExecutionContext
            ? $ctx->routing()->registry->pairFor($db)->reader->backingDriver()->pdo()
            : $ctx->driver()->pdo();
    }

    /**
     * Run a statement written by hand on the connection named `$db` (`null` ⇒ the default), and return its rows and its row
     * count. Its values are written `?`, or `$1` on PostgreSQL. In a transaction it is part of it; outside one it runs as
     * well, a write too. A statement that may write goes to the writer.
     *
     * @param list<mixed> $params
     */
    // @implements RAW-2, TX-9-1
    public static function execute(string $sql, array $params = [], ?string $db = null): RawResult
    {
        return Leaves::executeRaw($sql, $params, $db);
    }

    /**
     * The rows of {@see execute()}, run inside the `query` hooks.
     *
     * @param list<mixed> $params
     * @return list<\stdClass>
     */
    // @implements RAW-1
    public static function query(string $sql, array $params = [], ?string $db = null): array
    {
        return runMethod('query', null, static fn (string $s, array $p): array => Leaves::executeRaw($s, $p, $db)->rows, [$sql, $params]);
    }

    /**
     * Is this code in a {@see transaction()} of the database `$db` names (`null` ⇒ the default)? A transaction the application
     * began on its `\PDO` does not count, nor does one of another database. It never fails: outside a request, and before
     * {@see setConfig()}, it is `false`.
     */
    // @implements TX-10
    public static function inTransaction(?string $db = null): bool
    {
        $bound = Leaves::boundOrNull();
        return $bound !== null && TxAmbient::transaction($bound[0], $db) !== null;
    }

    /**
     * Run `$fn` with the reads of the default database on its writer.
     *
     * @param callable():mixed $fn
     */
    // @implements RW-3
    public static function withWriter(callable $fn): mixed
    {
        return \LiteDbModel\Runtime\withWriter($fn, Leaves::bound()[0]);
    }

    /**
     * The routing setup of one database: its reader (and writer) pool under `$name` (the default when null).
     *
     * @param array<string,mixed> $options
     */
    // @implements CONF-1
    private static function build(ConnectionConfig $reader, ?ConnectionConfig $writer, ?string $name, array $options): RoutingSetup
    {
        $factory = new class ($writer) implements PoolFactory {
            public function __construct(private readonly ?ConnectionConfig $writer)
            {
            }

            public function build(ResolvedConnectionConfig $config, string $role): array
            {
                $use = $role === 'writer' && $this->writer !== null ? resolveConnectionConfig($this->writer) : $config;
                return (new PdoPoolFactory())->build($use, $role);
            }
        };
        return \LiteDbModel\Runtime\setConfig(
            [new ConnectionSetup($factory, $reader, $name, $writer !== null)],
        );
    }

    /**
     * The `mysql` array as {@see MysqlOptions}; a key that is not one of its parameters fails.
     *
     * @param array<string,mixed> $fields
     */
    // @implements CONF-2
    private static function mysqlOptions(array $fields): MysqlOptions
    {
        if (isset($fields['ssl'])) {
            $fields['ssl'] = new MysqlSsl(...$fields['ssl']);
        }
        return new MysqlOptions(...$fields);
    }

    /**
     * The `postgres` array as {@see PostgresOptions}; a key that is not one of its parameters fails.
     *
     * @param array<string,mixed> $fields
     */
    // @implements CONF-5
    private static function postgresOptions(array $fields): PostgresOptions
    {
        if (isset($fields['ssl'])) {
            $fields['ssl'] = new PostgresSsl(...$fields['ssl']);
        }
        return new PostgresOptions(...$fields);
    }

    /**
     * The `$config` of the writer: what `$writer` leaves out, or gives as null, is `$config`'s.
     *
     * @param array<string,mixed> $config
     * @param array<string,mixed> $writer
     * @return array<string,mixed>
     */
    // @implements CONF-8
    private static function writerConfigOf(array $config, array $writer): array
    {
        return array_filter($writer, static fn (mixed $value, string $key): bool => $value !== null && !($key === 'queryTimeout' && $value == 0), ARRAY_FILTER_USE_BOTH) + $config;
    }

    /**
     * @param array<string,mixed> $c
     * @param ?string $databaseDriver for a `writerConfig`, the driver of the database it writes for
     */
    // @implements CONF-1, CONF-8, TX-6
    private static function connectionConfig(array $c, string $where, ?string $databaseDriver = null): ConnectionConfig
    {
        $driver = $c['driver'] ?? $databaseDriver ?? 'postgres';
        if (!in_array($driver, ['postgres', 'mysql', 'sqlite'], true)) {
            throw new \InvalidArgumentException("DBModel $where: unknown driver '$driver'");
        }
        // A TLS setting must not be dropped without notice.
        $refused = match (true) {
            $databaseDriver !== null && $driver !== $databaseDriver => "writerConfig has another driver than the reader's",
            array_key_exists('mysql2', $c) => 'the settings of the TypeScript `mysql2` are `mysql` here',
            default => null,
        };
        if ($refused !== null) {
            throw new SqlFailure(SqlFailure::KIND_DRIVER, 'fail', null, "litedbmodel: $refused");
        }
        return new ConnectionConfig(
            driver: $driver,
            host: $c['host'] ?? null,
            port: $c['port'] ?? null,
            database: $c['database'] ?? null,
            user: $c['user'] ?? null,
            password: $c['password'] ?? null,
            queryTimeout: ($c['queryTimeout'] ?? 0) > 0 ? (int) round($c['queryTimeout'] * 1000) : 0,
            keepAlive: $c['keepAlive'] ?? false,
            connectTimeoutMillis: (int) round(($c['timeout'] ?? 30) * 1000),
            busyTimeoutMillis: ($c['timeout'] ?? 0) > 0 ? (int) round($c['timeout'] * 1000) : null, // SQLite
            searchPath: $c['searchPath'] ?? null,
            charset: $driver === 'postgres' ? 'UTF8' : null, // whatever the database sets
            // The contents are read for MySQL alone: on another driver ConnectionConfig fails for their being there.
            mysql: isset($c['mysql']) ? self::mysqlOptions($driver === 'mysql' ? $c['mysql'] : []) : null,
            postgres: isset($c['postgres']) ? self::postgresOptions($driver === 'postgres' ? $c['postgres'] : (isset($c['postgres']['ssl']) ? ['ssl' => []] : [])) : null,
        );
    }

    // @implements CONF-3, CONF-3-1
    private static function checkLogger(mixed $logger): object
    {
        if (!is_object($logger)) {
            throw new \InvalidArgumentException("DBModel::setConfig: option 'logger' must be an object with debug, info, warning and error methods");
        }
        foreach (['debug', 'info', 'warning', 'error'] as $method) {
            if (!is_callable([$logger, $method])) {
                throw new \InvalidArgumentException("DBModel::setConfig: option 'logger' lacks the method '$method'");
            }
        }
        return $logger;
    }

    /** The middleware that hands each SQL statement to `$logger`: debug before it runs, error when it fails. */
    // @implements CONF-3, CONF-3-1
    private static function loggerMiddleware(object $logger): MiddlewareHandle
    {
        return createMiddleware([
            'execute' => function (callable $next, string $sql, array $params) use ($logger): mixed {
                $logger->debug("SQL: $sql", ['params' => $params]);
                try {
                    return $next($sql, $params);
                } catch (\Throwable $e) {
                    $logger->error("Query failed: $sql", ['exception' => $e]);
                    throw $e;
                }
            },
        ]);
    }
}
