<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * litedbmodel v2 SCP — the **connection routing + config contract** (Phase C / #91, PHP).
 *
 * The PHP port of the Phase C **API REFERENCE** `src/scp/connection-routing.ts` (#87), mirroring the
 * rust port (#88), the go port (#89) and the python port (#90). It builds ON the Phase A
 * {@see ExecutionContext} seam and the Phase A/B owned-connection transaction runtime; it does NOT
 * re-implement the seam — it supplies the pieces the routing-aware {@see RoutingExecutionContext}
 * uses to complete `connectionFor(intent)`'s resolution (steps 2-4). The field names + defaults, the
 * connection-registry shape, `withWriter` semantics, and the `connectionFor(intent)` resolution ORDER
 * mirror the TS contract EXACTLY.
 *
 * ## The `connectionFor(intent)` resolution order (design §3, v1 `DBModel.ts:313` parity)
 *
 * A statement's connection is resolved in THIS priority (first match wins):
 *   1. **active tx connection** — inside a transaction, the tx-owned connection (Phase A/B, resolved by
 *      the base {@see ExecutionContext} BEFORE routing, so a named-DB tx runs entirely on ONE pinned
 *      writer conn). A statement naming a DIFFERENT database than the tx opened on is REJECTED there
 *      rather than routed ({@see assertTxDbAgrees()}) — a transaction cannot span two databases.
 *   2. **writer scope** — inside a {@see withWriter} of the database, or in a request scope that already used
 *      this database's writer
 *      ({@see ConnectionScope}), a READ goes to the WRITER pool (Phase C — here).
 *   3. **read=reader / write=writer** — otherwise a read goes to the reader pool, a write to the
 *      writer pool (reader/writer separation; single-pool config ⇒ reader === writer).
 *   4. **named-DB routing** — the target pool is selected by `intent.db` (the connection NAME the
 *      bundle/model metadata carries — decorator-free; Phase F wires decorators) against the
 *      {@see ConnectionRegistry}; absent ⇒ the DEFAULT connection. Named-DB selection happens FIRST
 *      (it picks WHICH connection's reader/writer split steps 2-3 then apply to).
 *
 * ## Backward-compat (the hard constraint)
 *
 * Single DB, `reader === writer` (one pool), empty config, unnamed connection ⇒ BYTE-IDENTICAL to the
 * Phase A/B single-PDO behavior. The existing {@see Context::forPdo()} / {@see Context::of()} path is
 * UNCHANGED — routing is an OPT-IN extension via {@see setConfig()} / a {@see RoutingConfig}. A
 * registry built from ONE pool routes every intent to that one pool, and the writer scope only
 * ever diverts to a pool that is the SAME object — so nothing observable changes.
 *
 * ## PHP "pool" honesty — what pool sizing / keepAlive map to (READ THIS)
 *
 * The TS reference targets pg/mysql2 pools with an in-process min/max connection pool. **PHP is
 * 1-request-1-process**: there is no long-lived, shared, in-process min/max pool. `\PDO` offers
 * `PDO::ATTR_PERSISTENT` (a per-worker connection cached across requests by the SAPI), but NOT an
 * in-process concurrent pool the way pg/mysql2 do. So:
 *
 *   - **queryTimeout** — REAL. Set when the connection is made: a `statement_timeout` startup option (PG) /
 *     a `max_execution_time` in the init command (MySQL), so a runaway query is aborted by the SERVER.
 *   - **searchPath / charset** — REAL. Set when the connection is made (PG startup options, the MySQL init
 *     command); no statement runs for them afterwards.
 *   - **connection routing / reader-writer selection / named-DB / withWriter /
 *     closeAllPools** — REAL. Independent of pool sizing.
 *   - **keepAlive** — REAL where meaningful: {@see PDO::ATTR_PERSISTENT} (a keep-open persistent
 *     connection) is the PHP analogue of a warm pooled connection; the {@see PdoPoolFactory} maps
 *     `keepAlive` → `ATTR_PERSISTENT`. There is no per-probe TCP keepalive delay in `\PDO`, so
 *     `keepAliveInitialDelayMillis` has **no meaning in PHP and is IGNORED** (documented N/A).
 *   - **minPool / maxPool** — **N/A in PHP** (documented, not faked). PHP has no in-process
 *     concurrent connection pool to cap: one process holds ONE active `\PDO`, so there is no
 *     concurrency-cap to enforce (unlike pg/mysql2, where N async siblings hold N pooled connections).
 *     The fields are ACCEPTED (so the {@see ConnectionConfig} shape matches the other ports for
 *     cross-lang parity) and their resolved defaults are carried, but they DO NOT construct or bound
 *     anything — and this file does not pretend they do. A `maxPool` concurrency-cap test (like the TS
 *     one) is therefore NOT ported: PHP's execution model cannot support it, and faking it would be a
 *     lie. {@see PdoPoolFactory} does NOT read `minPool`/`maxPool` — they are inert by construction,
 *     not by a silently-dropped knob.
 *   - **connectTimeoutMillis** — REAL for opening a connection: {@see PdoPoolFactory} passes it as
 *     {@see PDO::ATTR_TIMEOUT}, which takes whole SECONDS, so the milliseconds are rounded UP
 *     (`ceil(ms / 1000)`) — the applied bound is never shorter than the configured one. For PG it
 *     bounds the whole connect (libpq `connect_timeout`). For MySQL it bounds the TCP connect only:
 *     a server that accepts the TCP connection and then never sends its handshake is bounded by
 *     `mysqlnd.net_read_timeout`, an ini value each connection captures at construction and applies
 *     to EVERY later read — so it cannot bound the handshake without also cutting off long queries,
 *     and it is not set here. `0` is the contract's "no limit" and reaches the drivers as
 *     `ATTR_TIMEOUT = 0`: libpq waits indefinitely; pdo_mysql reads 0 as "no connect timeout given"
 *     and bounds its TCP connect by php.ini `default_socket_timeout` instead, so for a MySQL connect
 *     with `0` that ini is `-1` (no limit) for the duration of the `\PDO` construction and is restored
 *     right after it (PHP runs one request per process, so nothing else reads it meanwhile).
 *     The other half of the knob, waiting for a free connection when the pool is at `maxPool`, has
 *     nothing to wait on in PHP (no in-process pool).
 *   - **idleTimeoutMillis** — **N/A in PHP**. There is no pool holding spare connections: the process holds its one
 *     `\PDO` until the request or command ends (or, with `keepAlive`, PHP keeps the persistent connection), and
 *     `\PDO` has no idle-close setting. The field is accepted for parity and is not read by {@see PdoPoolFactory}.
 */

// ── The runtime config (C3) — mirrors the TS ConnectionConfig / v1 DBConfig ────────

/**
 * Per-connection database config (C3) — the knobs a pool is built with. Mirrors the TS
 * {@see ConnectionConfig} field names + defaults EXACTLY (the cross-lang DATA contract). Every field
 * is optional with a documented default. See the file docblock for which knobs are REAL in PHP and
 * which are documented-N/A (`minPool`/`maxPool` = N/A; `keepAliveInitialDelayMillis` = N/A).
 */
// @implements CONF-1, CONF-8, TX-6
final class ConnectionConfig
{
    /**
     * The settings of one connection; a field left out takes its default.
     *
     * @param 'postgres'|'mysql'|'sqlite' $driver Driver dialect for this connection. @default 'postgres'
     * @param ?string $host DB host (server-based dialects).
     * @param ?int $port DB port.
     * @param ?string $database DB name (or file path for sqlite).
     * @param ?string $user Username.
     * @param ?string $password Password.
     * @param int $queryTimeout Per-statement timeout in MILLISECONDS (server-side statement_timeout /
     *        max_execution_time). 0 ⇒ no statement timeout. @default 0
     * @param bool $keepAlive Keep the connection warm (PHP: {@see PDO::ATTR_PERSISTENT}). @default false
     * @param int $keepAliveInitialDelayMillis N/A in PHP (no per-probe TCP keepalive delay in \PDO).
     *        Accepted for cross-lang parity; IGNORED. @default 10000
     * @param int $minPool N/A in PHP (no in-process connection pool). Accepted for parity; INERT. @default 0
     * @param int $maxPool N/A in PHP (no in-process connection pool). Accepted for parity; INERT. @default 10
     * @param int $connectTimeoutMillis Upper bound in MILLISECONDS on opening a connection, applied as
     *        {@see PDO::ATTR_TIMEOUT} rounded UP to whole seconds (PG: the whole connect; MySQL: the TCP
     *        connect — see the file docblock). 0 ⇒ no limit. @default 30000
     * @param int $idleTimeoutMillis N/A in PHP (no pool holding idle connections; see the file docblock).
     *        Accepted for parity; INERT. @default 10000
     * @param ?string $searchPath PG `search_path`, set when the connection is made (schema routing).
     * @param ?string $charset MySQL connection charset / PG client_encoding, set when the connection is made.
     * @param ?MysqlOptions $mysql TLS and public key settings of a MySQL connection; on another driver, the
     *        constructor fails.
     * @param ?int $busyTimeoutMillis SQLite: how long a statement waits on a locked database, applied as
     *        {@see PDO::ATTR_TIMEOUT} rounded UP to whole seconds; the other drivers do not read it.
     *        null ⇒ PDO's own (60 s). @default null
     * @param ?PostgresOptions $postgres TLS settings of a PostgreSQL connection; on another driver, `ssl` in them
     *        fails the constructor.
     */
    // @implements CONF-1, CONF-8, TX-6, TX-12
    public function __construct(
        public readonly string $driver = 'postgres',
        public readonly ?string $host = null,
        public readonly ?int $port = null,
        public readonly ?string $database = null,
        public readonly ?string $user = null,
        public readonly ?string $password = null,
        public readonly int $queryTimeout = 0,
        public readonly bool $keepAlive = false,
        public readonly int $keepAliveInitialDelayMillis = 10000,
        public readonly int $minPool = 0,
        public readonly int $maxPool = 10,
        public readonly int $connectTimeoutMillis = 30000,
        public readonly int $idleTimeoutMillis = 10000,
        public readonly ?string $searchPath = null,
        public readonly ?string $charset = null,
        public readonly ?MysqlOptions $mysql = null,
        public readonly ?PostgresOptions $postgres = null,
        public readonly ?int $busyTimeoutMillis = null,
    ) {
        // A TLS setting must not be dropped without notice.
        if ($mysql !== null && $driver !== 'mysql') {
            throw new SqlFailure(SqlFailure::KIND_DRIVER, 'fail', null, "litedbmodel: Mysql settings (TLS, public key) apply to MySQL only (driver $driver)");
        }
        if ($postgres?->ssl !== null && $driver !== 'postgres') {
            throw new SqlFailure(SqlFailure::KIND_DRIVER, 'fail', null, "litedbmodel: Postgres settings (TLS) apply to PostgreSQL only (driver $driver)");
        }
    }
}

/**
 * The resolved (defaults-applied) config the pool builder consumes — the PHP analogue of the TS
 * {@see ResolvedConnectionConfig}. In PHP {@see ConnectionConfig} already carries non-null defaults on
 * every knob, so {@see resolveConnectionConfig()} is (nearly) the identity — it exists so the ports'
 * public surface matches (a `resolve` step + a resolved type) and to make the "defaults applied"
 * boundary explicit.
 */
// @implements CONF-8
final class ResolvedConnectionConfig
{
    /**
     * The settings a pool is built from, with every field set.
     *
     * @param 'postgres'|'mysql'|'sqlite' $driver
     */
    // @implements CONF-8
    public function __construct(
        public readonly string $driver,
        public readonly ?string $host,
        public readonly ?int $port,
        public readonly ?string $database,
        public readonly ?string $user,
        public readonly ?string $password,
        public readonly int $queryTimeout,
        public readonly bool $keepAlive,
        public readonly int $keepAliveInitialDelayMillis,
        public readonly int $minPool,
        public readonly int $maxPool,
        public readonly int $connectTimeoutMillis,
        public readonly int $idleTimeoutMillis,
        public readonly ?string $searchPath,
        public readonly ?string $charset,
        public readonly ?MysqlOptions $mysql,
        public readonly ?PostgresOptions $postgres = null,
        public readonly ?int $busyTimeoutMillis = null,
    ) {
    }
}

/**
 * Apply the C3 defaults (queryTimeout=0, keepAlive=false, minPool=0, maxPool=10,
 * connectTimeoutMillis=30000, idleTimeoutMillis=10000).
 *
 * @internal
 */
// @implements CONF-8
function resolveConnectionConfig(?ConnectionConfig $config = null): ResolvedConnectionConfig
{
    $c = $config ?? new ConnectionConfig();
    return new ResolvedConnectionConfig(
        driver: $c->driver,
        host: $c->host,
        port: $c->port,
        database: $c->database,
        user: $c->user,
        password: $c->password,
        queryTimeout: $c->queryTimeout,
        keepAlive: $c->keepAlive,
        keepAliveInitialDelayMillis: $c->keepAliveInitialDelayMillis,
        minPool: $c->minPool,
        maxPool: $c->maxPool,
        connectTimeoutMillis: $c->connectTimeoutMillis,
        idleTimeoutMillis: $c->idleTimeoutMillis,
        searchPath: $c->searchPath,
        charset: $c->charset,
        mysql: $c->mysql,
        postgres: $c->postgres,
        busyTimeoutMillis: $c->busyTimeoutMillis,
    );
}

// ── The PHP "pool" (a \PDO holder) — the AsyncConnectionPool analogue ──────────────

/**
 * The PHP analogue of the TS {@see AsyncConnectionPool}: a provider that hands out a {@see Connection}
 * for a statement.
 *
 * PHP is 1-request-1-process with a single `\PDO` per connection target — there is NO in-process
 * concurrent connection pool (see the file docblock). So a "pool" here is a holder over ONE `\PDO`:
 * `acquire()` returns the {@see Connection} view and `release()` gives it back; a poisoned connection is
 * dropped (`release(destroy: true)`).
 *
 * @internal
 */
// @implements REQ-2, CONF-8
interface PdoPool
{
    /** Check out a {@see Connection}. */
    // @implements REQ-2, CONF-8
    public function acquire(): Connection;

    /** Return a connection. `$destroy` ⇒ the connection is poisoned and dropped. */
    // @implements REQ-2, CONF-8
    public function release(Connection $conn, bool $destroy = false): void;

    /** Close the underlying connection(s) — the {@see PoolCloser} target. */
    // @implements CONF-1-1
    public function close(): void;

    /** The connection's driver dialect (so the tx runtime picks the isolation prelude for the right engine). */
    // @implements TX-10-1
    public function driver(): string;

    /**
     * The backing {@see PdoDriver} (the ONE `\PDO` this pool holds). A transaction acquires its OWNED
     * connection by calling {@see PdoDriver::beginTx()} on THIS — so a named-DB tx runs entirely on the
     * target connection's writer `\PDO`: the tx-pin comes first in `connectionFor` for every statement
     * of the tx's own database, and a statement naming a DIFFERENT database is rejected rather than run on it.
     */
    // @implements RW-1, GEN-6
    public function backingDriver(): PdoDriver;
}

/**
 * A {@see PdoPool} over a {@see PdoDriver}, which opens another connection in the place of one that `release()` destroys.
 * The connection's session settings (queryTimeout / searchPath / charset) are made when the `\PDO` is
 * constructed ({@see PdoPoolFactory::connectFromConfig()}), not on checkout.
 *
 * @internal
 */
// @implements RW-1
final class PlainPdoPool implements PdoPool
{
    // @implements RW-1
    public function __construct(
        private readonly PdoDriver $backing,
        private readonly string $driver = 'postgres',
    ) {
    }

    // @implements REQ-2
    public function acquire(): Connection
    {
        return $this->backing->connection();
    }

    // @implements REQ-2
    public function release(Connection $conn, bool $destroy = false): void
    {
        // The connection keeps its settings.
        if ($destroy) {
            $this->backing->abandon();
        } else {
            $this->backing->endLeftOpen();
        }
    }

    // @implements CONF-1-1
    public function close(): void
    {
    }

    // @implements TX-10-1
    public function driver(): string
    {
        return $this->driver;
    }

    // @implements RW-1, GEN-6
    public function backingDriver(): PdoDriver
    {
        return $this->backing;
    }
}

// ── Reader/writer pool pair (C1) ───────────────────────────────────────────────────

/**
 * A reader/writer pool PAIR for ONE named connection (C1). `reader` serves read-intent statements;
 * `writer` serves write-intent statements, `withWriter` reads, and the reads after the scope used the writer. When a
 * connection has no separate replica, `reader === writer` is the SAME {@see PdoPool} object — routing
 * then always lands on that one pool (the single-pool backward-compat case). Mirrors the TS
 * {@see ReaderWriterPools}.
 *
 * @internal
 */
// @implements RW-1
final class ReaderWriterPools
{
    // @implements RW-1
    public function __construct(
        public readonly PdoPool $reader,
        public readonly PdoPool $writer,
    ) {
    }

    /** Build a pair where reader === writer (single-pool, backward-compat). */
    // @implements RW-1
    public static function single(PdoPool $pool): ReaderWriterPools
    {
        return new ReaderWriterPools($pool, $pool);
    }
}

// ── The connection registry (C2) — name → reader/writer pools ──────────────────────

/**
 * The reserved name of the DEFAULT (unnamed) connection. An `intent.db` of `null` uses this.
 *
 * @internal
 */
// @implements GEN-6
const DEFAULT_CONNECTION = 'default';

/**
 * Reject a statement that NAMES a database on a context that holds NO connection registry (the
 * single-connection {@see ExecutionContext}). The companion of {@see ConnectionRegistry::pairFor()}'s
 * unknown-name throw, and for the same reason: an unresolvable name must be LOUD, because the
 * alternative is running the statement against whatever single connection the context happens to hold —
 * a DIFFERENT database than the statement's model declares (#217). `null` (the default connection) is
 * the single-connection case itself and passes. Mirrors the TS `assertRoutableNamedDb` / go
 * `namedDBUnroutable` / rust + python `assert_routable_named_db`.
 *
 * @internal
 */
// @implements GEN-6
function effectiveConnection(?string $db): string
{
    return $db ?? DEFAULT_CONNECTION;
}

/**
 * Reject a statement whose named database is NOT the one the active transaction opened on.
 *
 * A transaction is ONE connection on ONE database: a statement that names a DIFFERENT database cannot be
 * executed atomically with it, by any amount of routing. So there are exactly two possible behaviors and
 * no third — run it on the transaction's database (silently the WRONG one) or refuse — and the first is
 * the silent default the tx pin used to produce: the pin is resolved BEFORE routing (it must be —
 * per-execution ownership depends on it), so `intent->db` was dropped unread and even an UNREGISTERED name
 * never surfaced (#217).
 *
 * `$txDb` is the transaction's own connection name ({@see RoutingExecutionContext::connectionName()}). An
 * UNNAMED statement agrees with any transaction — the ordinary in-body statement, which every named-DB tx
 * gate pins — and one naming the SAME database agrees too. Mirrors the TS `assertTxDbAgrees`.
 *
 * @internal
 */
// @implements GEN-6, GEN-6-1
function assertTxDbAgrees(?string $db, ?string $txDb): void
{
    if ($db === null) {
        return;
    }
    $want = effectiveConnection($db);
    $open = effectiveConnection($txDb);
    if ($want === $open) {
        return;
    }
    throw new \RuntimeException(
        "scp connection routing: a statement names connection '$want', but it is executing inside a "
        . "transaction opened on '$open' — a transaction is ONE connection on ONE database, so the two "
        . "cannot both be honored. Open the transaction on '$want', or issue the statement outside it."
    );
}

/** @internal */
// @implements GEN-6, GEN-6-1
function assertRoutableNamedDb(?string $db, string $contextDescription): void
{
    if (effectiveConnection($db) === DEFAULT_CONNECTION) {
        return;
    }
    throw new \RuntimeException(
        "scp connection routing: a statement names connection '$db', but it is executing on "
        . "$contextDescription — there is no connection registry to resolve the name against. Build the "
        . 'context from a RoutingConfig (setConfig/ConnectionRegistry), or drop the connection tag on the model.'
    );
}

/**
 * The multi-DB connection registry (C2): a map from a connection NAME → its {@see ReaderWriterPools}.
 * The routing ctx selects the pair by `intent.db` (the connection name the bundle/model metadata
 * carries — decorator-free; Phase F wires decorators), falling back to {@see DEFAULT_CONNECTION} when
 * unnamed. Selecting a name that was never registered is a LOUD error (a real wiring bug — never a
 * silent default fallback, which would run a query on the wrong DB; mirrors the TS
 * {@see ConnectionRegistry} + the V0 cross-DB relation registry's loud-fail policy).
 *
 * A single-DB deployment registers exactly one connection under {@see DEFAULT_CONNECTION} with
 * `reader === writer` ⇒ every intent routes to that one pool ⇒ byte-identical to Phase A/B.
 *
 * @internal
 */
// @implements GEN-6, RW-1
final class ConnectionRegistry
{
    /** @var array<string, ReaderWriterPools> name → reader/writer pools. */
    private array $connections;

    /**
     * @param array<string, ReaderWriterPools> $connections
     */
    // @implements GEN-6
    public function __construct(array $connections)
    {
        $this->connections = $connections;
    }

    /** Register `$name` → its pools in this registry (a name already registered is replaced). */
    // @implements GEN-6
    public function register(string $name, ReaderWriterPools $pools): void
    {
        $this->connections[$name] = $pools;
    }

    /** The reader/writer pair for `$name` (or {@see DEFAULT_CONNECTION} when `null`). Loud on a missing name. */
    // @implements GEN-6, GEN-6-1
    public function pairFor(?string $name): ReaderWriterPools
    {
        $key = effectiveConnection($name);
        $pair = $this->connections[$key] ?? null;
        if ($pair === null) {
            $known = implode(', ', array_map(static fn (string $k): string => "'{$k}'", array_keys($this->connections)));
            throw new \RuntimeException(
                "scp connection routing: no connection registered under name '{$key}' "
                . '(known: ' . ($known !== '' ? $known : '<none>') . '). Register it via '
                . 'setConfig/ConnectionRegistry, or drop the connection tag on the bundle/model.'
            );
        }
        return $pair;
    }

    /** The driver of the database `$name` names; `null` when none is registered under it ({@see pairFor()} says so). */
    // @implements GEN-6
    public function driverOf(string $name): ?string
    {
        return ($this->connections[$name] ?? null)?->writer->driver();
    }

    /** The registered connection names (for diagnostics / closeAllPools). @return list<string> */
    // @implements GEN-6
    public function names(): array
    {
        return array_values(array_keys($this->connections));
    }
}

/**
 * Incremental {@see ConnectionRegistry} builder (name → pools). Mirrors the TS ConnectionRegistryBuilder.
 *
 * @internal
 */
// @implements GEN-6
final class ConnectionRegistryBuilder
{
    /** @var array<string, ReaderWriterPools> */
    private array $connections = [];

    /** Register `$name` → its reader/writer pools (chainable). Re-adding a name overwrites it. */
    // @implements GEN-6
    public function add(string $name, ReaderWriterPools $pools): ConnectionRegistryBuilder
    {
        $this->connections[$name] = $pools;
        return $this;
    }

    /** Finalize into an immutable {@see ConnectionRegistry}. */
    // @implements GEN-6
    public function build(): ConnectionRegistry
    {
        if (count($this->connections) === 0) {
            throw new \RuntimeException(
                'scp connection routing: ConnectionRegistry must have at least the default connection'
            );
        }
        return new ConnectionRegistry($this->connections);
    }
}

// ── withWriter (C1) ────────────────────────────────────────────────────────────────

/**
 * The ambient "route reads to the writer" marker (mirror v1 `withWriter` writer context / the TS
 * `writerScopeStore` AsyncLocalStorage): the names of the connections whose reads go to the writer. PHP is
 * 1-request-1-process (no threads / async continuation), so a process-scoped set is the honest, race-free
 * equivalent — only ONE execution scope is live. {@see withWriter()} adds a name for the scope's duration and
 * removes it in a `finally`.
 *
 * @internal
 */
// @implements RW-3
final class WriterScope
{
    /** @var array<string,true> */
    private static array $names = [];

    /** Enter the writer scope of the connection `$name`. */
    // @implements RW-3
    public static function enter(string $name): void
    {
        self::$names[$name] = true;
    }

    /** Leave the writer scope of the connection `$name`. */
    // @implements RW-3
    public static function leave(string $name): void
    {
        unset(self::$names[$name]);
    }

    /** Is the current scope inside a {@see withWriter()} scope of the connection `$name`? */
    // @implements RW-3, MDB-1
    public static function has(string $name): bool
    {
        return isset(self::$names[$name]);
    }

    /** Is the current scope inside a {@see withWriter()} scope of any connection? */
    // @implements RW-3
    public static function active(): bool
    {
        return self::$names !== [];
    }
}

/**
 * True if the current execution scope is inside a {@see withWriter()} scope of the connection `$db`
 * (`null` ⇒ the default connection).
 *
 * @internal
 */
// @implements RW-3
function inWriterScope(?string $db = null): bool
{
    return WriterScope::has(effectiveConnection($db));
}

/**
 * Run `$fn` with the reads of the connection `$db` (`null` ⇒ the default connection) pinned to its WRITER
 * pool (mirror v1 `DBModel.withWriter` / the TS `withWriter`): every read of that database `$fn` issues
 * resolves its writer pool (read-your-writes without replication lag); the reads of the other databases keep
 * their own routing. Because this ALSO enters a read-only scope (via the ambient read-only ctx), ANY write
 * that passes the write check (`checkWrite`) inside `$fn` throws {@see WriteInReadOnlyContextError}. Nested
 * `withWriter` of the same database is idempotent (already in its writer scope ⇒ just run `$fn`). Inside a
 * transaction the tx-owned connection already wins in `connectionFor`, so a `withWriter` there is a no-op on
 * routing (matches v1).
 *
 * The write-reject half rides the AMBIENT read-only ctx ({@see TxAmbient}): the outermost {@see withWriter()}
 * pins a read-only-scoped ctx for `$fn`'s duration so {@see checkWrite()} rejects a write. If
 * a ctx is passed explicitly, the read-only marker is derived from the ctx pinned for its owner (the
 * open transaction, so the scope keeps its connection) or from the ctx itself; without one it is
 * derived from every ctx already pinned in this scope. With neither, the writer scope still diverts
 * reads (the routing half), but there is no ambient ctx to mark read-only against. Pass `$ctx` to
 * guarantee the write-reject half fires.
 *
 * @param callable():mixed $fn
 */
// @implements RW-3
function withWriter(callable $fn, ?ExecutionContext $ctx = null, ?string $db = null): mixed
{
    $name = effectiveConnection($db);
    if (WriterScope::has($name)) {
        return $fn();
    }
    $range = OpenRanges::enter('a withWriter');
    $outer = WriterScope::active();
    WriterScope::enter($name);
    // Pin a read-only-scoped ambient ctx so the write-reject half fires (v1's single writerContext is
    // BOTH writer-routing AND read-only); an enclosing withWriter has pinned it already. Prefer an explicit
    // ctx (its owner's pinned tx, if one is open); else derive from every ctx pinned in this scope.
    $bases = $outer ? [] : ($ctx !== null ? [currentContext($ctx) ?? $ctx] : TxAmbient::pinned());
    $prev = null;
    foreach ($bases as $base) {
        $before = TxAmbient::set($base->withReadOnly());
        $prev ??= $before;
    }
    try {
        return ConnectionScope::within($fn); // outside a request scope, the writer scope is one by itself
    } finally {
        if (OpenRanges::leave($range) && $prev !== null) {
            TxAmbient::restore($prev);
        }
        WriterScope::leave($name);
    }
}


// ── The request scope's connections (one per pool) ─────────────────────────────────

/**
 * The connections of ONE request scope. For every pool a statement resolves to, the scope checks out ONE
 * connection at the first statement and runs every later statement of that pool on it. A database whose pools
 * a scope never resolves to holds no connection. A transaction BEGINs on the writer pool's connection and does
 * not return it at COMMIT.
 *
 * Once a scope has used a database's WRITER (a transaction, a write, a {@see withWriter()} read)
 * every later read of that database runs on the writer until the scope ends —
 * the one direction reader → writer. The next scope starts on the reader.
 *
 * The scope is the span of the outermost {@see Leaves::withTransport()} or {@see withMiddlewareScope()}
 * ({@see open()}); the connections go back to their pools when it ends ({@see close()}). Outside both, in a SAPI
 * whose process ends with its request ({@see ONE_REQUEST_SAPIS}), the process is the scope: the process's
 * statements share one scope that is never closed, and its connections end with the process. In any other SAPI, such
 * as `cli`, a statement outside an opened scope is a
 * {@see SqlOutsideScopeError}: the process's scope would carry the connections and the writer marks of one unit of
 * work into the next. A nested scope joins the open one and returns nothing when it ends.
 *
 * PHP is single-threaded, so the scope needs no lock; statements run one after another on a connection, and a
 * statement issued while a transaction is open on the same routing config runs inside it
 * ({@see outerTransaction()}).
 *
 * @internal
 */
// @implements REQ-2, REQ-3, REQ-4, RW-2
final class ConnectionScope
{
    /** The SAPIs ({@see PHP_SAPI}) whose process ends with its request. */
    private const ONE_REQUEST_SAPIS = ['fpm-fcgi', 'cgi-fcgi', 'apache2handler', 'litespeed', 'cli-server', 'frankenphp'];

    /** The scope an outermost withTransport / withMiddlewareScope opened, or null. */
    private static ?ConnectionScope $open = null;
    /** The number of the latest request scope opened. */
    private static int $requests = 0;
    /** The scope of the process, for statements outside any opened scope. */
    private static ?ConnectionScope $process = null;

    /** @var array<int, array{pool: PdoPool, conn: Connection}> the held connection per pool object. */
    private array $held = [];
    /** @var array<int, ReaderWriterPools> the databases (pool pairs) whose writer this scope has used. */
    private array $writerUsed = [];

    /** The scope statements run in: the opened one, else the process's; in neither, {@see SqlOutsideScopeError}. */
    // @implements REQ-2
    public static function current(): ConnectionScope
    {
        return self::$open ?? self::process() ?? throw new SqlOutsideScopeError();
    }

    /** The scope of the process, in a SAPI whose process ends with its request; null in any other. */
    // @implements REQ-1
    private static function process(): ?ConnectionScope
    {
        return self::$process ?? (in_array(PHP_SAPI, self::ONE_REQUEST_SAPIS, true) ? self::$process = new ConnectionScope() : null);
    }

    /**
     * `$fn`, in the scope statements run in; where there is none, in a scope of its own that ends with it (a
     * transaction outside a request scope is one by itself).
     *
     * @template T
     * @param callable():T $fn
     * @return T
     */
    // @implements REQ-1
    public static function within(callable $fn): mixed
    {
        $own = self::$open === null && self::process() === null ? self::open() : null;
        try {
            return $fn();
        } finally {
            $own?->close();
        }
    }

    /** Open a scope, or return null when one is already open (the caller then joins it). */
    // @implements REQ-2, REQ-4
    public static function open(): ?ConnectionScope
    {
        if (self::$open !== null) {
            return null;
        }
        self::$requests++;
        return self::$open = new ConnectionScope();
    }

    /** The number of the request in progress: each scope {@see open()} opens is one. */
    // @implements REQ-2
    public static function request(): int
    {
        return self::$requests;
    }

    /** End an opened scope: every held connection goes back to its pool. */
    // @implements REQ-2, REQ-4, RW-2
    public function close(): void
    {
        if (self::$open === $this) {
            self::$open = null;
            // A statement that outlives the scope runs in the process's scope, where there is one, on the writer of a
            // database this scope used the writer of.
            $process = $this->writerUsed === [] ? null : self::process();
            foreach ($process === null ? [] : $this->writerUsed as $pair) {
                $process->markWriter($pair);
            }
        }
        $held = $this->held;
        $this->held = [];
        foreach ($held as $h) {
            $h['pool']->release($h['conn'], false);
        }
    }

    /** The scope's connection of `$pool`: checked out at the first call. */
    // @implements REQ-2
    public function connection(PdoPool $pool): Connection
    {
        $id = spl_object_id($pool);
        if (!isset($this->held[$id])) {
            $this->held[$id] = ['pool' => $pool, 'conn' => $pool->acquire()];
        }
        return $this->held[$id]['conn'];
    }

    /** Has the scope a connection of `$pool`? */
    // @implements REQ-2, TX-16
    public function holds(PdoPool $pool): bool
    {
        return isset($this->held[spl_object_id($pool)]);
    }

    /**
     * Let go of `$pool` everywhere: the connection of it the open scope and the process's scope hold, and the
     * writer marks that name it. Called when the pool is closed.
     */
    // @implements REQ-2
    public static function release(PdoPool $pool): void
    {
        foreach ([self::$open, self::$process] as $scope) {
            if ($scope === null) {
                continue;
            }
            $scope->discard($pool);
            foreach ($scope->writerUsed as $id => $pair) {
                if ($pair->reader === $pool || $pair->writer === $pool) {
                    unset($scope->writerUsed[$id]);
                }
            }
        }
    }

    /** Drop the scope's connection of `$pool` (poisoned — no reset); the next statement checks out a new one. */
    // @implements REQ-2, TX-4
    public function discard(PdoPool $pool): void
    {
        $id = spl_object_id($pool);
        $h = $this->held[$id] ?? null;
        if ($h !== null) {
            unset($this->held[$id]);
            $pool->release($h['conn'], true);
        }
    }

    /** The scope has used the writer of the database `$pair`. */
    // @implements REQ-3, RW-2
    public function markWriter(ReaderWriterPools $pair): void
    {
        $this->writerUsed[spl_object_id($pair)] = $pair;
    }

    // @implements REQ-3, RW-2
    public function usedWriter(ReaderWriterPools $pair): bool
    {
        return isset($this->writerUsed[spl_object_id($pair)]);
    }
}

// ── The routing config a RoutingExecutionContext carries (C1+C2+C3) ────────────────

/**
 * The routing configuration a {@see RoutingExecutionContext} carries to complete its
 * `connectionFor(intent)` resolution (steps 2-4): the multi-DB {@see ConnectionRegistry}. Mirrors the TS {@see RoutingConfig}.
 */
// @implements RW-1, GEN-6
final class RoutingConfig
{
    /** The connections statements are routed to. */
    // @implements RW-1, GEN-6
    public function __construct(
        public readonly ConnectionRegistry $registry,
    ) {
    }
}

/**
 * Resolve WHICH {@see PdoPool} serves a statement given its {@see StatementIntent} and the routing
 * config — the completion of `connectionFor`'s steps 2-4 (step 1, the tx-pin, is handled by the base
 * {@see ExecutionContext} BEFORE calling this). The order (mirrors the TS `resolvePool`):
 *
 *   1. **named-DB** (`intent.db`) selects the {@see ReaderWriterPools} pair (loud on unknown name).
 *   2. within that pair: a WRITE ⇒ the writer pool.
 *   3. a READ in a {@see withWriter()} scope of that database, OR in a request scope
 *      ({@see ConnectionScope}) that already used this database's writer ⇒ the writer pool (read-your-writes).
 *      A scope marks the database as writer-used whenever this resolves to the writer.
 *   4. otherwise a READ ⇒ the reader pool.
 *
 * Single-pool (reader === writer) ⇒ every branch returns the same pool (backward-compat).
 *
 * @internal
 */
// @implements RW-1, RW-2, REQ-3, RW-3, GEN-6
function resolvePool(StatementIntent $intent, RoutingConfig $routing): PdoPool
{
    $pair = $routing->registry->pairFor($intent->db);
    $scope = ConnectionScope::current();
    if ($intent->write || inWriterScope($intent->db) || $scope->usedWriter($pair)) {
        // The writer; the database then stays on its writer until the scope ends.
        $scope->markWriter($pair);
        return $pair->writer;
    }
    return $pair->reader; // plain read → reader
}

// ── The routing-aware ExecutionContext (C1+C2+C3) ──────────────────────────────────

/**
 * A {@see ExecutionContext} that completes `connectionFor(intent)`'s steps 2-4 (reader/writer split,
 * withWriter, named-DB routing) from a {@see RoutingConfig}. The tx-pin (step 1) is
 * inherited from the base {@see ExecutionContext}: a tx-scoped ctx's pinned connection is resolved
 * FIRST, so a named-DB transaction runs entirely on ONE pinned writer conn — and a statement naming a
 * DIFFERENT database is rejected there rather than routed.
 *
 * Because the base ctx resolves `$pinned` first, this subclass only reaches routing for a NON-tx
 * statement. It acquires the resolved pool's connection per statement (applying the session config) and
 * releases it — the PHP analogue of the TS `PooledAsyncContext.connectionFor` acquire/run/release, with
 * PHP's release running SYNCHRONOUSLY after the statement via a {@see RoutedConnection} wrapper.
 *
 * `withConnection` (the tx pin) preserves the routing so a read issued AFTER the tx (on the writer the scope used)
 * still routes. Inside the tx the pinned connection serves every statement of the tx's own database — an unnamed one, or
 * one naming the connection the tx opened on; a statement naming a DIFFERENT database is rejected
 * ({@see assertTxDbAgrees()}) — a transaction cannot span two databases.
 *
 * @internal
 */
// @implements RW-1, GEN-6
final class RoutingExecutionContext extends ExecutionContext
{
    /**
     * @param string|null $connection the NAMED database this ctx's TRANSACTION opened on (`null` ⇒ the
     *        default connection). Set by {@see routedTransaction()} when it pins the writer, and inherited
     *        by {@see withConnection()} / {@see withReadOnly()}. A STATEMENT names its DB per call
     *        ({@see StatementIntent::$db}); a transaction has no statement to carry one, so its target
     *        rides here — the php analogue of the go / python / rust ctx `connection` field and of the TS
     *        ALS pin's own name. {@see connectionFor()} compares the two.
     */
    // @implements RW-1, GEN-6
    public function __construct(
        PdoDriver $driver,
        MiddlewareChain $middleware,
        private readonly RoutingConfig $routing,
        ?Connection $pinned = null,
        bool $readOnly = false,
        private readonly ?string $connection = null,
    ) {
        parent::__construct($driver, $middleware, $pinned, $readOnly);
    }

    /**
     * The identity a transaction pinned for this ctx is keyed by ({@see TxAmbient}): the routing config. A
     * routed transaction opens on the writer of a NAMED connection, so no single `\PDO` names it; every
     * ctx over this config resolves its statements through the same registry and so joins it, while a ctx
     * over another config does not.
     */
    // @implements TX-10-2
    public function pinOwner(): object
    {
        return $this->routing;
    }

    /** The routing config (so the tx runtime can reach the registry). */
    // @implements RW-1
    public function routing(): RoutingConfig
    {
        return $this->routing;
    }

    /** Derive a ctx of the database `$connection` that runs outside the transactions that are open. */
    // @implements GEN-6, MDB-1
    public function outsideTransactions(?string $connection): self
    {
        $ctx = new self($this->driver(), $this->middleware, $this->routing, null, $this->readOnly(), $connection);
        $ctx->outside = true;
        return $ctx;
    }

    /** The NAMED database this ctx's transaction opened on (`null` ⇒ the default connection). */
    // @implements GEN-6
    public function connectionName(): ?string
    {
        return $this->connection;
    }

    /**
     * Resolve WHICH connection a statement runs on (§3). STEP 1: the tx-owned (pinned) connection wins
     * (the base ctx's `$pinned` — a named-DB tx runs entirely on it, for every statement of the tx's own database;
     * a statement naming a DIFFERENT database is rejected there rather than routed). STEPS 2-4: {@see resolvePool()}
     * selects the pool by intent; the returned {@see RoutedConnection} acquires the pool's connection
     * (applying session config), runs the statement, and releases it (session reset) — one acquire per
     * statement, mirroring the TS per-statement owned-connection wrapper.
     */
    // @implements RW-1, GEN-6, TX-10-2
    public function connectionFor(StatementIntent $intent): Connection
    {
        // STEP 1 (§3): the tx-owned (pinned) connection, for every statement of the tx's own database (a statement
        // naming a DIFFERENT database is rejected). It may be pinned on THIS ctx (a tx-scoped
        // derivation) OR carried in the AMBIENT holder ({@see TxAmbient}) under this ctx's owner — the PHP
        // analogue of the TS ALS store: a statement issued via the OUTER routing ctx while a
        // routedTransaction() body runs on the same config still resolves the tx-owned connection, and
        // one on a ctx over ANOTHER config does not.
        //
        // A statement that names a DIFFERENT database than the transaction opened on cannot be honored on
        // that connection — a transaction is ONE connection on ONE database — so it is LOUD rather than
        // silently executed against the transaction's database (#217).
        $pinned = $this->pinnedConnection();
        if ($pinned !== null) {
            assertTxDbAgrees($intent->db, $this->connection);
            return $pinned;
        }
        $outer = TxAmbient::for($this, $intent->db);
        if ($outer?->inTransaction() === true) {
            return $outer->connectionFor($intent); // resolve the ambient tx's pinned connection
        }
        // STEPS 2-4 (§3): named-DB → reader/writer split → withWriter. `resolvePool`
        // returns WHICH pool serves this intent; the returned wrapper acquires/runs/releases one owned
        // connection per statement (per-statement acquire, mirroring the TS wrapper).
        $pool = resolvePool($intent, $this->routing);
        return new RoutedConnection($pool, ConnectionScope::current());
    }

    /**
     * Derive a tx-scoped ctx pinning `$conn` — preserving the routing config + read-only marker so a
     * read AFTER the tx still routes. Overrides the base so the derived ctx is a
     * {@see RoutingExecutionContext} (not a plain one).
     */
    // @implements RW-1, GEN-6
    public function withConnection(Connection $conn, bool $tx): ExecutionContext
    {
        $derived = new RoutingExecutionContext(
            $this->driver(),
            $this->middleware,
            $this->routing,
            $tx ? $conn : null,
            $this->readOnly(),
            $this->connection,
        );
        $derived->given = $this->given;
        return $derived;
    }

    /**
     * Derive a read-only-scoped routing ctx (write-reject). Overrides the base to keep routing — AND the
     * transaction's connection NAME, which this derivation must carry for the same reason it carries the
     * pin: it keeps the pinned connection, so dropping the name left a tx-scoped ctx that still resolved
     * B's connection while claiming to be on the default. A statement naming the tx's OWN database then
     * failed the agreement check ({@see assertTxDbAgrees()}) and one naming the DEFAULT ran on B — both
     * halves of #217 reopened, reachable from {@see withWriter()} (which derives exactly this ctx).
     */
    // @implements TX-9
    public function callerTransaction(): bool
    {
        return false; // the pools are this runtime's own
    }

    // @implements RW-3, GEN-6
    public function withReadOnly(): ExecutionContext
    {
        return new RoutingExecutionContext(
            $this->driver(),
            $this->middleware,
            $this->routing,
            $this->pinnedConnection(),
            true,
            $this->connection,
        );
    }
}

/**
 * A {@see Connection} view over a resolved {@see PdoPool}. It runs every statement on the scope's
 * ({@see ConnectionScope}) one connection of the pool, which `acquire()`s it at the first statement (applying
 * the config's session statements) and `release()`s it when the scope ends (running the reset statements so a
 * persistent-PDO reuse does not leak session state). When a statement fails because the connection failed
 * ({@see isConnectionError()}), the connection is dropped DESTROYED, skipping the reset, and the next
 * statement checks out a new one; any other SQL failure keeps the same connection.
 *
 * @internal
 */
// @implements REQ-2
final class RoutedConnection implements Connection
{
    // @implements REQ-2
    public function __construct(private readonly PdoPool $pool, private readonly ConnectionScope $scope)
    {
    }

    /**
     * @template T
     * @param callable(Connection): T $f
     * @return T
     */
    // @implements REQ-2
    private function on(callable $f): mixed
    {
        try {
            return $f($this->scope->connection($this->pool));
        } catch (\Throwable $e) {
            // Only a failed connection is dropped (no reset); an SQL failure leaves the connection usable.
            if (isConnectionError($e)) {
                $this->scope->discard($this->pool);
            }
            throw $e;
        }
    }

    /**
     * The server may have closed a connection that is open since an earlier scope, which the first statement of this one tells:
     * a read that can be sent again ({@see isResendableStatement()}) runs once more, on another connection.
     */
    // @implements REQ-2, TX-8, TX-16
    public function execute(string $sql, array $params, ?ReadSpec $spec = null): array
    {
        $first = !$this->scope->holds($this->pool);
        $kept = false;
        $read = static function (Connection $c) use ($sql, $params, $spec, $first, &$kept): array {
            $kept = $first && $c instanceof PdoDriver && $c->isOpen();
            return $spec === null ? $c->execute($sql, $params) : $c->execute($sql, $params, $spec);
        };
        try {
            return $this->on($read);
        } catch (\Throwable $e) {
            if (!$kept || !isConnectionError($e) || !isResendableStatement($sql)) {
                throw $e;
            }
            return $this->on($read);
        }
    }

    // @implements REQ-2
    public function run(string $sql, array $params, bool $byHand = false): RunInfo
    {
        return $this->on(static fn (Connection $c): RunInfo => $byHand ? $c->run($sql, $params, true) : $c->run($sql, $params));
    }

    // @implements REQ-2
    public function control(string $sql): void
    {
        // Phase D #96: a runtime tx-control statement. In a routed deployment tx-control is issued on
        // the PINNED tx connection (a {@see TxConnectionAdapter}, which wins in `connectionFor`), so
        // this non-tx routed path is not the tx-control terminal in practice; it is implemented
        // faithfully (acquire → control → release) to satisfy the {@see Connection} contract.
        $this->on(static function (Connection $c) use ($sql): void {
            $c->control($sql);
        });
    }
}

// ── setConfig / closeAllPools (C3 public surface) ──────────────────────────────────

/**
 * A driver's pool factory: BUILD a {@see PdoPool} from a {@see ResolvedConnectionConfig}, returning the
 * pool + a closer. The PHP analogue of the TS {@see PoolFactory} shape `(config, role) -> { pool, close }`.
 *
 * In PHP a factory constructs a `\PDO` from the config's connection params and applies the CONSTRUCTION
 * knobs that ARE meaningful here — `keepAlive` → {@see PDO::ATTR_PERSISTENT} (a warm persistent
 * connection), `connectTimeoutMillis` → {@see PDO::ATTR_TIMEOUT}. Pool sizing (`minPool`/`maxPool`),
 * `idleTimeoutMillis` and `keepAliveInitialDelayMillis` are N/A in PHP (no in-process pool / no per-probe TCP
 * keepalive delay in \PDO — see the file docblock) and are NOT read by
 * {@see PdoPoolFactory} — they are inert by construction, not by a silently-dropped knob.
 *
 * `$role` ('reader'|'writer') lets a factory build a distinct replica connection for the reader vs. the
 * writer (a real reader/writer split would target different hosts via role-varied config); a factory
 * that returns the SAME pool for both roles collapses to single-pool (reader === writer).
 */
// @implements CONF-1, CONF-8
interface PoolFactory
{
    /**
     * Build the pool of one role (`reader` or `writer`) from the resolved config, with its closer.
     *
     * @return array{pool: PdoPool, close: PoolCloser}
     */
    // @implements CONF-1, CONF-8
    public function build(ResolvedConnectionConfig $config, string $role): array;
}

/** A pool CLOSER — closes a pool's underlying connection(s) (PHP: drop the last \PDO ref via the holder). */
// @implements CONF-1-1
final class PoolCloser
{
    /** @var callable():void */
    private $close;

    /**
     * A closer that runs `$close`.
     *
     * @param callable():void $close
     */
    // @implements CONF-1-1
    public function __construct(callable $close)
    {
        $this->close = $close;
    }

    /** Close the pool. */
    // @implements CONF-1-1
    public function __invoke(): void
    {
        ($this->close)();
    }
}

/**
 * The reference {@see PoolFactory} for `\PDO` (PG / MySQL / SQLite). Constructs a `\PDO` from the
 * {@see ResolvedConnectionConfig} connection params, applying `keepAlive` → {@see PDO::ATTR_PERSISTENT}
 * (the PHP analogue of a warm pooled connection) and `connectTimeoutMillis` → {@see PDO::ATTR_TIMEOUT}
 * at construction, which is at the first use of the pool. Wraps it in a {@see PdoDriver} and a {@see PlainPdoPool}; the session knobs (queryTimeout/searchPath/charset) are set at construction.
 * PostgreSQL gets a {@see PgLivePdo} (a `\PDO` that takes `$N` placeholders); MySQL and SQLite get a plain `\PDO`.
 *
 * Pool sizing (`minPool`/`maxPool`), `idleTimeoutMillis` + `keepAliveInitialDelayMillis` are N/A in PHP and are NOT read here
 * (documented; see the file docblock) — no in-process pool to cap, no per-probe keepalive delay.
 *
 * A caller may inject a pre-built `\PDO` (e.g. a shared test connection over the docker port) via
 * {@see PdoPoolFactory::forExisting()} so the reader/writer pair can wrap the SAME live connection —
 * routing is then observable independently of a real replica split (as the TS recording pools do).
 */
// @implements CONF-1, CONF-8
final class PdoPoolFactory implements PoolFactory
{
    /** @var (callable(ResolvedConnectionConfig, string): \PDO)|null an override that supplies the \PDO. */
    private $connect;

    /**
     * A factory of `\PDO` pools.
     *
     * @param (callable(ResolvedConnectionConfig, string): \PDO)|null $connect override the \PDO construction
     *        (e.g. wrap a shared/existing connection). Default: construct from the config.
     */
    // @implements CONF-1
    public function __construct(?callable $connect = null)
    {
        $this->connect = $connect;
    }

    /** Once a request: PDO has no way to stop a statement of SQLite. */
    // @implements TX-6-1
    private static function warnNoSqliteTimeout(): void
    {
        static $warned = false;
        if (!$warned) {
            $warned = true;
            \error_log('litedbmodel: queryTimeout is not applied to SQLite: PDO cannot stop a statement');
        }
    }

    /** A factory that hands out an EXISTING `\PDO` for BOTH roles (single-pool over a shared connection). */
    // @implements RW-1, CONF-1
    public static function forExisting(\PDO $pdo): PdoPoolFactory
    {
        return new PdoPoolFactory(static fn (ResolvedConnectionConfig $c, string $role): \PDO => $pdo);
    }
    /** The pool of `$role` with its closer. Its `\PDO` (the override given to the constructor, else one made from `$config`) is opened at the first use. */

    // @implements CONF-1, CONF-8
    public function build(ResolvedConnectionConfig $config, string $role): array
    {
        $open = fn (): \PDO => $this->connect !== null ? ($this->connect)($config, $role) : self::connectFromConfig($config);
        if ($config->driver === 'sqlite' && $config->queryTimeout > 0) {
            self::warnNoSqliteTimeout();
        }
        // A TLS path that is no file, under which no connection can be made, fails at the setup, before the first use.
        $ssl = $this->connect === null && $config->driver === 'mysql' ? $config->mysql?->ssl : null;
        if ($ssl !== null && self::namesNoFile($ssl->rejectUnauthorized ? $ssl->ca : null, $ssl->cert, $ssl->key)) {
            throw self::tlsPathFailure(0);
        }
        $driver = new PdoDriver(null, $open);
        $pool = new PlainPdoPool($driver, $config->driver);
        return ['pool' => $pool, 'close' => new PoolCloser($driver->close(...))];
    }

    /**
     * One `-c name=value` of the PostgreSQL `options` startup parameter. The value is escaped for libpq's
     * options syntax: a whitespace character or a backslash is preceded by a backslash, so a value such as
     * `app, public` stays one value.
     */
    // @implements CONF-8
    private static function pgStartupOption(string $name, string $value): string
    {
        return "-c {$name}=" . preg_replace('/[\s\\\\]/', '\\\\$0', $value);
    }

    /**
     * Construct a `\PDO` from the config's connection params, applying `keepAlive` →
     * {@see PDO::ATTR_PERSISTENT} and, for the server dialects, `connectTimeoutMillis` →
     * {@see PDO::ATTR_TIMEOUT} (whole seconds, rounded up) at construction. PG → {@see PgLivePdo}, MySQL and SQLite → a
     * plain `\PDO`. On SQLite `ATTR_TIMEOUT` is the busy-lock wait, not a connect bound: it is set from
     * `busyTimeoutMillis`, when that is given.
     */
    // @implements CONF-1, CONF-8, CONF-2, CONF-5, CONF-10, TX-12, TX-12-01
    public static function connectFromConfig(ResolvedConnectionConfig $config): \PDO
    {
        $opts = [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION];
        // keepAlive → a persistent connection (the PHP analogue of a warm pooled connection).
        if ($config->keepAlive) {
            // PDO shares a persistent connection by DSN, user and password. What MySQL is given beside them joins that key.
            $opts[\PDO::ATTR_PERSISTENT] = $config->driver === 'mysql' ? hash('sha256', serialize([$config->mysql, $config->charset, $config->queryTimeout])) : true;
        }
        $connectTimeoutSeconds = (int) ceil($config->connectTimeoutMillis / 1000);
        switch ($config->driver) {
            case 'postgres':
                $dsn = "pgsql:host={$config->host};port={$config->port};dbname={$config->database}";
                $dsn .= $config->postgres?->dsnParameters() ?? '';
                // queryTimeout / searchPath / charset travel with the connection startup: no statement is run for them.
                $startup = [];
                if ($config->queryTimeout > 0) {
                    $startup[] = self::pgStartupOption('statement_timeout', (string) $config->queryTimeout);
                }
                if ($config->searchPath !== null) {
                    $startup[] = self::pgStartupOption('search_path', $config->searchPath);
                }
                if ($startup !== []) {
                    // The options string is quoted in the DSN: `\` and `'` are escaped there.
                    $dsn .= ";options='" . addcslashes(implode(' ', $startup), "\\'") . "'";
                }
                if ($config->charset !== null) {
                    // A parameter of its own: a connection pooler may refuse `options`.
                    $dsn .= ";client_encoding='" . addcslashes($config->charset, "\\'") . "'";
                }
                $opts[\PDO::ATTR_TIMEOUT] = $connectTimeoutSeconds;
                $open = static fn (): PgLivePdo => new PgLivePdo($dsn, (string) $config->user, (string) $config->password, $opts);
                if ($config->keepAlive) {
                    // PDO opens another connection in the place of a persistent one that broke while nobody used it. For one of
                    // PostgreSQL it reads what the server sent, no more than a part at a time: the first time what the server
                    // said, the second the end of the connection. Nothing is sent. For one of MySQL it asks the server.
                    $open();
                }
                return $open();
            case 'mysql':
                $dsn = "mysql:host={$config->host};port={$config->port};dbname={$config->database}";
                $opts[\PDO::ATTR_TIMEOUT] = $connectTimeoutSeconds;
                $opts[\PDO::ATTR_EMULATE_PREPARES] = false;
                // One init statement, made with the connection, sets the configured character set and query timeout.
                $init = array_filter([
                    $config->charset !== null ? "NAMES {$config->charset}" : null,
                    $config->queryTimeout > 0 ? "SESSION max_execution_time = {$config->queryTimeout}" : null,
                ]);
                if ($init !== []) {
                    $opts[\PDO::MYSQL_ATTR_INIT_COMMAND] = 'SET ' . implode(', ', $init);
                }
                // An UPDATE's affected-row count is the number of rows it matched, as on the TypeScript connection.
                $opts[LiveDb::mysqlFoundRows()] = true;
                $opts += $config->mysql?->pdoAttributes() ?? [];
                // connectTimeoutMillis = 0 (no limit): pdo_mysql reads ATTR_TIMEOUT 0 as "none given"
                // and bounds the TCP connect by default_socket_timeout, so that ini is lifted to -1 (no
                // limit) for this construction only.
                $previousSocketTimeout = $config->connectTimeoutMillis === 0
                    ? ini_set('default_socket_timeout', '-1')
                    : false;
                try {
                    return new \PDO($dsn, (string) $config->user, (string) $config->password, $opts);
                } catch (\PDOException $e) {
                    throw self::mysqlFailure($e, $config->mysql?->ssl);
                } finally {
                    if (is_string($previousSocketTimeout)) {
                        ini_set('default_socket_timeout', $previousSocketTimeout);
                    }
                }
            case 'sqlite':
                if ($config->busyTimeoutMillis !== null) {
                    $opts[\PDO::ATTR_TIMEOUT] = (int) ceil($config->busyTimeoutMillis / 1000);
                }
                $sqlite = new \PDO("sqlite:{$config->database}", null, null, $opts);
                $sqlite->exec('PRAGMA foreign_keys = ON');
                return $sqlite;
            default:
                throw new \RuntimeException("scp connection routing: unknown driver '{$config->driver}'");
        }
    }

    /**
     * What a failed MySQL connection throws: `$e`, or, when one of the TLS settings is not a file, a failure with a
     * fixed text and no previous one. It keeps the number of `$e`.
     */
    // @implements CONF-2
    private static function mysqlFailure(\PDOException $e, ?MysqlSsl $ssl): \PDOException
    {
        return $ssl !== null && self::namesNoFile($ssl->ca, $ssl->cert, $ssl->key) ? self::tlsPathFailure((int) $e->getCode()) : $e;
    }

    // @implements CONF-2
    private static function namesNoFile(?string ...$paths): bool
    {
        foreach ($paths as $path) {
            if ($path !== null && !@is_file($path)) {
                return true;
            }
        }
        return false;
    }

    // @implements CONF-2
    private static function tlsPathFailure(int $number): \PDOException
    {
        $failure = new \PDOException(
            'scp mysql: cannot connect: `ssl.ca`, `ssl.cert` and `ssl.key` take the path of a PEM file',
        );
        $failure->errorInfo = ['HY000', $number, null];
        return $failure;
    }
}

/**
 * One connection's inputs to {@see setConfig()}: its NAME (default when absent), its
 * {@see ConnectionConfig}, and a {@see PoolFactory} that {@see setConfig()} CALLS with the resolved
 * config to construct the pool(s). Mirrors the TS {@see ConnectionSetup}.
 *
 * `$separateWriter = true` asks the factory for a DISTINCT writer pool (reader/writer replica split);
 * otherwise the factory's reader pool is reused as the writer (single-pool, reader === writer).
 */
// @implements CONF-1
final class ConnectionSetup
{
    /** One connection: its pool factory, settings (null: the defaults), name (null: the default one), and whether the writer gets a pool of its own. */
    // @implements CONF-1
    public function __construct(
        public readonly PoolFactory $poolFactory,
        public readonly ?ConnectionConfig $config = null,
        public readonly ?string $name = null,
        public readonly bool $separateWriter = false,
    ) {
    }
}

/**
 * The C3 `setConfig` result: the {@see RoutingConfig} a {@see RoutingExecutionContext} runs on, plus a
 * `close()` that shuts every constructed pool (closeAllPools). Mirrors the TS `buildRoutingConfig`
 * result `{ routing, close }`.
 */
// @implements CONF-1, CONF-1-1
final class RoutingSetup
{
    /** The routing config to run on, and the closer of the pools it was built with. */
    // @implements CONF-1, CONF-1-1
    public function __construct(
        public readonly RoutingConfig $routing,
        public readonly PoolCloser $close,
    ) {
    }

    /** Close every constructed pool (the closeAllPools surface). */
    // @implements CONF-1-1
    public function closeAllPools(): void
    {
        ($this->close)();
    }
}

/**
 * The C3 `setConfig` — {@see buildRoutingConfig()}'s PHP name. Build a {@see RoutingConfig} from one or
 * more {@see ConnectionSetup}s (the one named `default`, or the first unnamed, is the default
 * connection). For each setup: resolve the config, CALL its {@see PoolFactory} to construct the
 * pool(s) — so `keepAlive` and the session knobs (queryTimeout/searchPath/charset) are applied at
 * construction. Mirrors the TS `buildRoutingConfig`.
 *
 * (PHP honesty: pool SIZING `minPool`/`maxPool` is N/A here — see the file docblock — so unlike the TS
 * reference there is no "sizing is the sole cap" step. `keepAlive` is the meaningful construction knob.)
 *
 * @param list<ConnectionSetup> $setups
 */
// @implements CONF-1, RW-1, GEN-6
function setConfig(
    array $setups,
): RoutingSetup {
    if (count($setups) === 0) {
        throw new \RuntimeException('scp setConfig: at least one connection setup is required');
    }
    $builder = new ConnectionRegistryBuilder();
    /** @var list<PoolCloser> $closers */
    $closers = [];
    foreach ($setups as $s) {
        $resolved = resolveConnectionConfig($s->config);
        // CONSTRUCT the reader pool from the resolved config (keepAlive lands at construction).
        $readerBuilt = $s->poolFactory->build($resolved, 'reader');
        $closers[] = $readerBuilt['close'];
        $reader = $readerBuilt['pool'];
        if ($s->separateWriter) {
            $writerBuilt = $s->poolFactory->build($resolved, 'writer');
            $closers[] = $writerBuilt['close'];
            $pair = new ReaderWriterPools($reader, $writerBuilt['pool']);
        } else {
            $pair = ReaderWriterPools::single($reader); // reader === writer (one constructed pool)
        }
        $builder->add($s->name ?? DEFAULT_CONNECTION, $pair);
    }
    $routing = new RoutingConfig($builder->build());
    $close = new PoolCloser(static function () use ($closers): void {
        // Close every DISTINCT closer (deduped by identity), then throw the first failure (if any).
        $first = null;
        $seen = [];
        foreach ($closers as $c) {
            $id = spl_object_id($c);
            if (isset($seen[$id])) {
                continue;
            }
            $seen[$id] = true;
            try {
                ($c)();
            } catch (\Throwable $e) {
                $first ??= $e;
            }
        }
        if ($first !== null) {
            throw $first;
        }
    });
    return new RoutingSetup($routing, $close);
}

/**
 * Alias for {@see setConfig()} under the TS reference's name, for callers mirroring the TS surface
 * (`buildRoutingConfig(setups)`). Same behavior.
 *
 * @param list<ConnectionSetup> $setups
 */
// @implements CONF-1, RW-1, GEN-6
function buildRoutingConfig(
    array $setups,
): RoutingSetup {
    return setConfig($setups);
}

/**
 * Build a {@see RoutingExecutionContext} from a {@see RoutingConfig} (the routing-aware ctx a routed
 * deployment threads in place of {@see Context::forPdo()}). The default connection's WRITER pool's
 * backing driver is used for the base ctx's `driver()` (the non-routed tx accessor); routing resolves
 * the actual per-statement pool from the registry. Convenience over the ctor.
 */
// @implements RW-1
function routingContext(RoutingConfig $routing, ?MiddlewareChain $middleware = null): RoutingExecutionContext
{
    // The base ctx's driver() is the DEFAULT connection's writer backing driver — the tx path's
    // non-routed accessor. Named-DB tx routing overrides it per {@see routedTransaction()}.
    $defaultWriter = $routing->registry->pairFor(null)->writer;
    // Phase D (#96): default to the AMBIENT-sourced chain (resolves the current scope's registry at
    // wrap time) so a routed deployment gets middleware too; empty registry ⇒ byte-identical.
    return new RoutingExecutionContext($defaultWriter->backingDriver(), $middleware ?? Context::ambientChain(), $routing);
}

/**
 * The C1/C2 routing-aware {@see transaction()} boundary. It runs the SAME Phase B public
 * {@see transaction()} (retry / isolation / nested-join / write=tx guard — UNCHANGED) but:
 *
 *   - **C2 named-DB tx pin**: it acquires the tx's OWNED connection from the WRITER pool of the target
 *     connection (`$connection` name, or the default) — so a named-DB transaction runs ENTIRELY on that
 *     ONE pinned writer `\PDO`. The active-tx pin comes FIRST in `connectionFor`, so every UNNAMED
 *     in-body statement — read or write — runs on that ONE connection, and so does one naming THAT
 *     connection. One naming a DIFFERENT database is REJECTED ({@see assertTxDbAgrees()}): a transaction
 *     cannot span two databases, so running it on this one would be the wrong database, silently (#217).
 *   - **C1 the writer of the scope**: the request scope marks the database as writer-used, so reads issued AFTER the
 *     tx route to the writer pool until the scope ends (read-your-writes); the next scope starts on the reader.
 *
 * It delegates to the base {@see transaction()} on a ctx whose base `driver()` is the target
 * connection's writer backing driver (so `withTransactionDecided` BEGINs on the right `\PDO`). Outside a request
 * scope, where the process is not one, the transaction is a request scope of its own ({@see ConnectionScope::within()}).
 *
 * @param callable():mixed $fn
 */
// @implements RW-1, GEN-6, TX-10-2, REQ-3, TX-4
function routedTransaction(
    RoutingExecutionContext $ctx,
    callable $fn,
    ?TransactionOptions $options = null,
    string $dialectName = 'postgres',
    ?string $connection = null,
): mixed {
    // NESTED-TX JOIN: already inside a tx on this database ⇒ the base transaction() joins the outer, which
    // already holds the writer. One on another database is not this one's, so this call opens its own.
    OpenRanges::check(); // before a connection is taken for it
    $open = TxAmbient::transaction($ctx, $connection);
    if ($open !== null) {
        return transaction($open, $fn, $options, $dialectName);
    }
    return ConnectionScope::within(static fn (): mixed => openedTransaction($ctx, $fn, $options, $dialectName, $connection));
}

/**
 * The transaction {@see routedTransaction()} opens on the writer of the database `$connection` names, in the scope
 * statements run in.
 *
 * @param callable():mixed $fn
 * @internal
 */
// @implements RW-1, TX-10
function openedTransaction(RoutingExecutionContext $ctx, callable $fn, ?TransactionOptions $options, string $dialectName, ?string $connection): mixed
{
    $opts = $options ?? new TransactionOptions();
    // C2: the tx BEGINs on the target connection's WRITER pool's backing driver (named-DB pin). The whole
    // named-DB tx runs on ONE writer \PDO: every UNNAMED in-body statement resolves the pinned connection
    // (STEP 1), one naming THIS connection does too, and one naming a DIFFERENT database is REJECTED — a
    // transaction cannot span two databases. The name rides on the tx ctx so STEP 1 can tell them apart.
    $writerPool = $ctx->routing()->registry->pairFor($connection)->writer;
    $given = $opts->connection;
    $writerDriver = $given instanceof \PDO ? new PdoDriver($given) : $writerPool->backingDriver();
    $txCtx = new RoutingExecutionContext(
        $writerDriver,
        $ctx->middleware,
        $ctx->routing(),
        null,
        false,
        $connection,
    );
    $txCtx->given = $given;
    if ($given instanceof AcquiredConnection) {
        $given->assertFor($connection);
    }

    // The tx's connection is the scope's ({@see ConnectionScope}) connection of the writer pool, as every
    // routed statement's is ({@see RoutedConnection}): its `acquire()` applied the config's session statements
    // (queryTimeout / searchPath / charset) on the `\PDO` the tx then BEGINs on. The tx does not return it at
    // COMMIT — the scope does — and the database stays on its writer until then. It is dropped DESTROYED
    // (reset skipped) only when the tx left it unusable, the same rule a failed routed statement follows.
    $scope = ConnectionScope::current();
    $scope->markWriter($ctx->routing()->registry->pairFor($connection));
    if ($given instanceof \PDO) {
        return transaction($txCtx, $fn, $opts, $dialectName);
    }
    $scope->connection($writerPool);
    if ($given instanceof AcquiredConnection) {
        $given->assertOn($writerDriver);
    }
    try {
        return transaction($txCtx, $fn, $opts, $dialectName);
    } catch (\Throwable $e) {
        // Keep the scope's connection unless it is unusable: a failed connection, or a BEGIN or ROLLBACK that failed.
        if (isConnectionError($e) || $writerDriver->lastTxUnusable()) {
            $scope->discard($writerPool);
        }
        throw $e;
    }
}
