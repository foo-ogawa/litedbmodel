<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * litedbmodel v2 SCP — the **ExecutionContext + central execute/run seam** (Phase A / #79, PHP).
 *
 * The PHP port of the TS contract-defining artifact `src/scp/exec-context.ts` (#75), mirroring the
 * rust port `rust/litedbmodel_runtime/src/exec_context.rs` (#76), the go port
 * `go/litedbmodel_runtime/exec_context.go` (#77) and the python port
 * `python/litedbmodel_runtime/exec_context.py` (#78). It replaces the raw `\PDO $db` threaded
 * through the central functions ({@see execute()} / {@see run()} / {@see runGuarded()})
 * with an {@see ExecutionContext} that carries:
 *
 *   1. a **connection provider** — {@see ExecutionContext::connectionFor()} `(intent)` resolves WHICH
 *      connection a statement runs on (the tx-owned connection, else the primary PDO; Phase A wires
 *      only the tx-owned + single-DB cases, reader/writer/named-DB are B/C/D on this seam);
 *   2. a **middleware chain** — {@see ExecutionContext::$middleware}, wrapping every SQL (empty in
 *      Phase A = passthrough; the registration API is Phase D — this is only the hook point);
 *   3. a **pinned tx connection** — a tx-scoped ctx pins ONE owned connection so every statement in a
 *      transaction body of the tx's own database (an unnamed one, or one naming that database) runs on it (per-execution connection
 *      ownership, §3).
 *
 * ## The central seam (§2) — ALL SQL funnels through here
 *
 * ```
 *   execute(ctx, sql, params) -> Rows      // SELECT / RETURNING reads
 *   run(ctx, sql, params)     -> RunInfo   // INSERT/UPDATE/DELETE, BEGIN/COMMIT/ROLLBACK
 * ```
 *
 * Both do the SAME three things, in order:
 *   ① run the middleware chain (empty ⇒ passthrough, behavior unchanged);
 *   ② resolve the connection via `ctx->connectionFor(intent)`;
 *   ③ execute on that connection (the ONLY driver contact point).
 *
 * Every direct `$db->prepare(sql)->execute()` / `$db->exec()` in the read / tx / relation path is
 * replaced by a call through this seam. A `grep` for `->prepare(` / `->exec(` outside the connection
 * adapters (this module's {@see PdoConnection} + {@see PdoTxConnection}, and the LiveDb PDO
 * subclasses, which ARE the ONE driver contact) comes up empty in the runtime SQL path — that is the AC.
 *
 * ## ONE interface, not sync/async-bifurcated (contract flag)
 *
 * The TS reference bifurcates into `ExecutionContext`/`execute` (better-sqlite3, sync) and
 * `AsyncExecutionContext`/`executeAsync` (pg/mysql2, async) because that split is TS-runtime specific.
 * Per the #79 contract flags the PHP port **collapses to ONE interface**: PDO is a single blocking
 * API — there is exactly ONE {@see ExecutionContext} / one {@see execute()} / one {@see run()}. There
 * is likewise **no executeSafeIntegers** — that is a better-sqlite3 #59 BIGINT toggle; PDO returns
 * BIGINT as a native string (PG/MySQL) or a plain value (SQLite), so the read seam is a plain execute.
 *
 * ## Per-execution connection ownership (§3) — the concurrent-tx fix
 *
 * A transaction acquires ONE connection via {@see PdoDriver::beginTx()} (a {@see PdoTxConnection}
 * owned handle — the PHP analogue of v1 `PoolTransaction` / go's `*sql.Tx`), pins it into a tx-scoped
 * {@see ExecutionContext} **propagated as an EXPLICIT argument** (§3 table: PHP has no
 * AsyncLocalStorage / contextvars), runs its body (every statement of the tx's own database resolves that connection via
 * `connectionFor`, and a statement naming a DIFFERENT database is rejected), COMMITs/ROLLBACKs on the SAME owned connection, and releases it EXACTLY ONCE.
 *
 * PHP is 1-request-1-process, so there is exactly ONE `\PDO` (no pool) and it can hold exactly ONE
 * active transaction; the tx therefore OWNS that connection for its span (the single-connection
 * ownership model — the PHP analogue of Python's SQLite `_SqliteTxConnection`). There is NO
 * driver-global / static shared-tx slot: `beginTx()` returns a fresh owned handle each call, and the
 * seam combinator is the SOLE releaser. See the class docs on why in-process concurrent-tx isolation
 * is N/A for PHP (the multi-statement atomicity + ownership contract IS fully exercised).
 */

// ── The ONE driver contact point (§5) — a Connection ──────────────────────────

/**
 * The ONE driver contact point (§5): a resolved connection a statement runs on. Outside a tx this is
 * the primary {@see PdoDriver} (each `prepare` = the one in-proc/live PDO); inside a tx it is the
 * tx-owned {@see PdoTxConnection} handle. The seam is the ONLY caller; the runtime SQL path never
 * touches a `$pdo->prepare(...)` directly.
 */
interface Connection
{
    /**
     * Run a SELECT / RETURNING statement; return the raw rows (FETCH_OBJ, byte-identical to the
     * pre-seam path).
     *
     * @param list<mixed> $params
     * @return list<\stdClass>
     */
    public function execute(string $sql, array $params): array;

    /**
     * Run a non-returning write / DDL statement; return the affected summary.
     *
     * @param list<mixed> $params
     */
    public function run(string $sql, array $params): RunInfo;

    /**
     * Run a tx-CONTROL statement (BEGIN / COMMIT / ROLLBACK / isolation `SET`) on this connection.
     * Issued via the driver's `exec()` (NOT a prepared statement) — byte-identical to the audited
     * Phase A/B tx-control path (`$pdo->exec('BEGIN')`), which matters on live PG/MySQL where a
     * server-side PREPARE of a transaction-control statement is unreliable. The seam
     * ({@see runControl()}) routes tx-control through the middleware chain to THIS terminal, so a
     * registered middleware OBSERVES the runtime BEGIN/COMMIT/ROLLBACK (Phase D #96, owner option A —
     * 5-language parity with the TS reference that routes them through `run`), while the physical
     * statement stays `exec()` on the SAME owned connection.
     */
    public function control(string $sql): void;
}

/**
 * A {@see Connection} that also answers rows by position (the SELECT's column order), the form a generated
 * module reads. A connection without it is asked for `\stdClass` rows, which are then put in column order.
 *
 * @internal
 */
interface PositionalConnection extends Connection
{
    /**
     * `$columns` names the columns in order, for a connection that has to read rows by name.
     *
     * @param list<mixed> $params
     * @param list<string> $columns
     * @return list<list<mixed>>
     */
    public function rows(string $sql, array $params, array $columns): array;

    /**
     * As {@see rows()}, for a statement whose columns are known only from its result: `$at` receives
     * column name => position (the last one of a repeated name), or `[]` when there is no row.
     *
     * @param list<mixed> $params
     * @param array<string, int>|null $at
     * @return list<list<mixed>>
     */
    public function namedRows(string $sql, array $params, ?array &$at): array;
}

/** The summary of a non-returning write: affected-row count + last insert id (mirrors better-sqlite3). */
final class RunInfo
{
    public function __construct(
        public readonly int $changes,
        public readonly int|string $lastInsertRowid,
    ) {
    }
}

/**
 * One `\PDO` and its prepared statements: the one place this runtime prepares a statement, passes it its
 * values, and takes its rows. {@see PdoDriver} owns it, and a transaction's handle runs on it too, because a
 * statement belongs to the connection that prepared it.
 *
 *  - **The cursor.** A statement is reused, so it must not be left with rows pending: reads exhaust it, and a
 *    write that returned rows, or a statement that failed, is closed.
 *  - **The size.** The key is the SQL text, and IN-lists and multi-row VALUES are expanded by count, so the
 *    set of distinct statements is not bounded. Past {@see MAX} entries the map is dropped whole.
 *  - **The values.** `PDOStatement::execute()` sends `false` as an empty string (and `true` as `1`), which no
 *    boolean or integer column accepts, so `false` is sent as `0`.
 *  - **The placeholders.** A PostgreSQL statement arrives with `$1…$N`, the text a middleware sees; PDO binds `?`
 *    and sends no value for `$1`, so it is prepared with `?` ({@see StaticBundle::positionalPlaceholders()}), and a
 *    statement whose numbers are not in order is given its values in the order it names them.
 *  - **The failures.** The `\PDO` may be the application's, with an error mode that does not throw: a failure it
 *    only answers is thrown here, and so is a value missing on SQLite, which reads it as NULL and says nothing.
 *    The attributes of the `\PDO` are read, never set.
 */
final class PdoConnection implements PositionalConnection
{
    private const MAX = 128;

    /** @var array<string, \PDOStatement|MysqlReturningStatement> keyed by the SQL text as the caller passes it. */
    private array $stmts = [];

    /** @var array<string, int> on SQLite, how many values each of {@see $stmts} takes. */
    private array $wanted = [];

    /** @var array<string, list<int>> on PostgreSQL, the numbers of the placeholders of a statement that has them in another order than 1, 2, 3 …. */
    private array $numbers = [];

    private ?string $driver = null;

    /** @internal the runtime's transaction on this connection: it is told of a statement that fails. */
    public ?PdoTxConnection $tx = null;
    /** @internal a statement of {@see $tx} failed: the next one is sent only if the transaction is still there. */
    public bool $failed = false;

    public function __construct(private readonly \PDO $pdo)
    {
    }

    /** The raw PDO. */
    public function pdo(): \PDO
    {
        return $this->pdo;
    }

    public function execute(string $sql, array $params): array
    {
        return $this->rows($sql, $params, [], \PDO::FETCH_OBJ);
    }

    /** @param int $mode the form of a row: `FETCH_NUM`, or `FETCH_OBJ` for {@see execute()} */
    public function rows(string $sql, array $params, array $columns, int $mode = \PDO::FETCH_NUM): array
    {
        $stmt = $this->executed($sql, $params);
        try {
            $rows = $stmt->fetchAll($mode);
            if ($stmt->errorCode() !== '00000') {
                throw self::failure($stmt);
            }
            return $rows;
        } catch (\Throwable $e) {
            throw $this->statementFailed($e, $stmt);
        }
    }

    /** The first row is read by name: PostgreSQL answers `getColumnMeta()` with a query of its own per column. */
    public function namedRows(string $sql, array $params, ?array &$at): array
    {
        $at = [];
        $stmt = $this->executed($sql, $params);
        try {
            $first = $stmt->fetch(\PDO::FETCH_ASSOC);
            if ($first === false) {
                return [];
            }
            $rows = $stmt->fetchAll(\PDO::FETCH_NUM);
            if ($stmt->errorCode() !== '00000') {
                throw self::failure($stmt);
            }
            $names = array_keys($first);
            $width = $stmt->columnCount();
            if (count($names) !== $width) {
                // A name occurs twice: the row read by name holds the last value of it, which is the one read.
                $names = [];
                for ($i = 0; $i < $width; $i++) {
                    $names[] = $stmt->getColumnMeta($i)['name'];
                }
                $first = array_map(static fn (string $name): mixed => $first[$name], $names);
            }
        } catch (\Throwable $e) {
            throw $this->statementFailed($e, $stmt);
        }
        $at = array_flip($names);
        array_unshift($rows, array_values($first));
        return $rows;
    }

    public function run(string $sql, array $params): RunInfo
    {
        $stmt = $this->executed($sql, $params);
        // PostgreSQL has no last insert id: PDO reads it with `lastval()`, which raises for a write that touched no
        // sequence, and the raise aborts the transaction. It reports 0 there, as the other languages do.
        $info = new RunInfo($stmt->rowCount(), $this->driver() === 'pgsql' ? 0 : (int) $this->pdo->lastInsertId());
        if ($stmt->columnCount() > 0) {
            try {
                $stmt->fetchAll(\PDO::FETCH_NUM); // SQLite ends the statement, and reports a failure to commit, with the last row
                if ($stmt->errorCode() !== '00000') {
                    throw self::failure($stmt);
                }
            } catch (\Throwable $e) {
                throw $this->statementFailed($e, $stmt);
            }
            self::close($stmt);
        }
        return $info;
    }

    public function control(string $sql): void
    {
        // exec() (NOT prepare) — byte-identical to the Phase A `$pdo->exec('BEGIN'/'COMMIT'/...)`.
        if ($this->pdo->exec($sql) === false) {
            throw self::failure($this->pdo);
        }
    }

    /**
     * Inside a transaction, after a statement failed with `$error`: did the database end the transaction with it, so
     * that the connection commits every further statement by itself?
     */
    public function rolledBackBy(\PDOException $error): bool
    {
        $errno = pdoErrorCodes($error)['errno'];
        return match ($this->driver()) {
            // ER_LOCK_DEADLOCK; ER_LOCK_WAIT_TIMEOUT where the server is set to undo more than the statement
            'mysql' => $errno === 1213 || ($errno === 1205 && $this->rollsBackOnTimeout()),
            'sqlite' => $this->sqliteTransactionEnded(),
            default => false,
        };
    }

    private function rollsBackOnTimeout(): bool
    {
        try {
            return (int) $this->rows('SELECT @@innodb_rollback_on_timeout', [], [])[0][0] === 1;
        } catch (\Throwable) {
            return false; // the connection is gone: it runs nothing more
        }
    }

    /** Asked with a BEGIN, which SQLite refuses inside a transaction: before PHP 8.4 PDO does not know of one that exec() opened. */
    private function sqliteTransactionEnded(): bool
    {
        try {
            if (@$this->pdo->exec('BEGIN') === false) {
                return false;
            }
        } catch (\PDOException) {
            return false;
        }
        $this->pdo->exec('ROLLBACK');
        return true;
    }

    /** Is a transaction open that can only be rolled back? PostgreSQL answers no statement in one. */
    public function aborted(): bool
    {
        return $this->driver() === 'pgsql' && !answers($this);
    }

    private function driver(): string
    {
        return $this->driver ??= $this->pdo->getAttribute(\PDO::ATTR_DRIVER_NAME);
    }

    /** @param array<mixed> $params */
    private function executed(string $sql, array $params): \PDOStatement|MysqlReturningStatement
    {
        if ($this->failed) {
            if ($this->tx->rolledBack()) {
                throw new TransactionRolledBackError($this->tx->failure());
            }
            $this->failed = false;
        }
        $stmt = $this->stmts[$sql] ?? $this->prepare($sql);
        $params = \array_values($params);
        if (\in_array(false, $params, true)) {
            foreach ($params as $i => $value) {
                if ($value === false) {
                    $params[$i] = 0;
                }
            }
        }
        if ($this->wanted !== [] && \count($params) < $this->wanted[$sql]) {
            throw self::failed('HY093', null, 'the statement takes ' . $this->wanted[$sql] . ' values, got ' . \count($params));
        }
        if ($this->numbers !== [] && isset($this->numbers[$sql])) {
            $params = self::numbered($params, $this->numbers[$sql]);
        }
        try {
            if (!$stmt->execute($params)) {
                throw self::failure($stmt);
            }
        } catch (\Throwable $e) {
            throw $this->statementFailed($e, $stmt);
        }
        return $stmt;
    }

    /** Close the statement that failed with `$e`, and tell the transaction. */
    private function statementFailed(\Throwable $e, \PDOStatement|MysqlReturningStatement $stmt): \Throwable
    {
        self::close($stmt);
        $this->tx?->failed($e);
        return $e;
    }

    private function prepare(string $sql): \PDOStatement|MysqlReturningStatement
    {
        if (count($this->stmts) >= self::MAX) {
            $this->stmts = $this->wanted = $this->numbers = [];
        }
        $driver = $this->driver();
        $numbers = null;
        $stmt = $this->pdo->prepare($driver === 'pgsql' ? StaticBundle::positionalPlaceholders($sql, $numbers) : $sql);
        if ($stmt === false) {
            throw self::failure($this->pdo);
        }
        if ($driver === 'sqlite') {
            $this->wanted[$sql] = StaticBundle::sqliteParameterCount($sql);
        } elseif ($numbers !== null) {
            $this->numbers[$sql] = $numbers;
        }
        return $this->stmts[$sql] = $stmt;
    }

    /**
     * The values of a statement in the order of its `?`s. PDO would not see a number that is missing or a value that
     * is left over: they fail as PostgreSQL fails them.
     *
     * @param list<mixed> $params
     * @param list<int> $numbers
     * @return list<mixed>
     */
    private static function numbered(array $params, array $numbers): array
    {
        $count = \max($numbers);
        if (\in_array(0, $numbers, true)) {
            throw self::failed('42P02', null, 'there is no parameter $0');
        }
        for ($n = 1; $n <= $count; $n++) {
            if (!\in_array($n, $numbers, true)) {
                throw self::failed('42P18', null, "could not determine data type of parameter \${$n}");
            }
        }
        if (\count($params) !== $count) {
            throw self::failed('08P01', null, 'bind message supplies ' . \count($params) . " parameters, but the statement requires {$count}");
        }
        return \array_map(static fn (int $n): mixed => $params[$n - 1], $numbers);
    }

    /**
     * The failure `$failed` holds and did not throw: that of a connection which only answers `false`, or what stopped
     * a read before its end — `fetchAll()` ends without an error when SQLite, which computes the rows one by one,
     * fails past the first.
     */
    private static function failure(\PDO|\PDOStatement $failed): \PDOException
    {
        return self::failed(...$failed->errorInfo());
    }

    private static function failed(string $state, int|string|null $code, ?string $message): \PDOException
    {
        $e = new \PDOException("SQLSTATE[{$state}]: {$code} {$message}");
        $e->errorInfo = [$state, $code, $message];
        return $e;
    }

    /** Close a statement's cursor; on a dead connection that fails too, and the caller has its own error. */
    private static function close(\PDOStatement|MysqlReturningStatement $stmt): void
    {
        try {
            $stmt->closeCursor();
        } catch (\Throwable) {
        }
    }
}

// ── The SQL driver seam (§5) — prepare + beginTx over a \PDO ───────────────────

/**
 * The minimal SQL-driver seam the runtime needs: a {@see Connection} for the non-tx path plus a
 * {@see PdoDriver::beginTx()} that acquires an OWNED tx handle. This is the PHP analogue of the
 * Python `Driver` (prepare + begin_tx) / go's `*sql.DB` (Query/Exec + Begin). A single `\PDO`
 * backs it (PHP has no pool); the tx therefore owns THAT `\PDO` for its span.
 */
final class PdoDriver
{
    private \PDO $pdo;
    /** @internal {@see connection()}; read here once per statement. */
    public PdoConnection $conn;

    /**
     * @param (\Closure(): \PDO)|null $connect opens a new `\PDO` from this driver's own connection parameters
     *        — given by {@see PdoPoolFactory::build()}, which built `$pdo` from them. {@see beginTx()} uses it
     *        to replace a connection that failed the probe of a retry after a connection error. `null` for
     *        a driver over a caller's `\PDO` ({@see Context::forPdo()}), whose parameters it does not have.
     */
    public function __construct(\PDO $pdo, private readonly ?\Closure $connect = null)
    {
        $this->use($pdo);
    }

    /** Make `$pdo` this driver's connection. */
    private function use(\PDO $pdo): void
    {
        $this->pdo = $pdo;
        $this->conn = new PdoConnection($pdo);
    }

    /** The raw PDO (so callers that must reach the driver — LiveDb resets — still can). */
    public function pdo(): \PDO
    {
        return $this->pdo;
    }

    /** The non-tx {@see Connection} adapter (the ONE driver contact for reads / non-tx writes). */
    public function connection(): PdoConnection
    {
        return $this->conn;
    }

    /**
     * Acquire an OWNED {@see PdoTxConnection} for a transaction (per-execution connection ownership,
     * §3). It ONLY hands out the owned connection handle — it does NOT issue any SQL.
     *
     * **Phase D #96 (owner option A):** the isolation prelude + `BEGIN` are NO LONGER issued here.
     * The seam combinator ({@see withTransactionDecided()}) pins the returned handle FIRST, then
     * issues the prelude + `BEGIN` THROUGH the seam ({@see runControl()}) on the pinned connection —
     * so a registered middleware OBSERVES the runtime BEGIN (full parity with the TS reference that
     * routes BEGIN/COMMIT through `run`). The physical statement is still `$pdo->exec(...)` on the SAME
     * owned connection (the {@see Connection::control()} terminal), so the audited Phase A/B behavior —
     * ownership, single active tx, byte-identical tx-control text, isolation-SET ordering — is
     * unchanged; only the middleware-visibility is added.
     *
     * A fresh handle every call (no static/driver-global slot) — the removal the design mandates.
     * PHP's single `\PDO` can hold ONE active transaction, so the handle owns THAT connection.
     *
     * `$checkAttempts` > 0 (a retry after a connection error): the connection may be dead after a failover
     * or a restart, so each acquired handle is first sent a harmless `SELECT 1` (directly on the connection,
     * not through the middleware). On failure the handle is released as destroyed and the dead `\PDO` is
     * discarded: a new one is opened from this driver's connection parameters (`$connect`) and probed in
     * turn, at most `$checkAttempts` in all, and the last probe's error is thrown when every one failed. A
     * driver without connection parameters (over a caller's `\PDO`) cannot open another, so it probes the
     * same one again. The probe only shows the connection is usable, not whether the failed statement ran
     * on the server. 0 ⇒ no probe (a first attempt). Twin of the TS `acquireCheckedConnection`.
     */
    public function beginTx(int $checkAttempts = 0): PdoTxConnection
    {
        for ($attempt = 1; ; $attempt++) {
            $tx = new PdoTxConnection($this->conn);
            if ($checkAttempts === 0) {
                return $tx;
            }
            try {
                $tx->execute('SELECT 1', []);
                return $tx;
            } catch (\Throwable $e) {
                $tx->release(true);
                if ($attempt >= $checkAttempts) {
                    throw $e;
                }
                $this->reconnect();
            }
        }
    }

    /** Replace a connection that is lost; false for a caller's `\PDO`, whose parameters this driver does not have. */
    public function reconnect(): bool
    {
        if ($this->connect === null) {
            return false;
        }
        // Dropping the last reference to the dead \PDO closes it.
        $this->use(($this->connect)());
        return true;
    }
}

/**
 * The OWNED tx handle over a `\PDO` (Phase A / #79) — the PHP analogue of v1 `PoolTransaction` /
 * go's `*sql.Tx` / python's `_SqliteTxConnection`. It holds ONE connection (PHP's single `\PDO`) for
 * the transaction's whole duration: every statement in the tx body of the tx's own database runs on it, as the
 * {@see Connection} its ctx pins
 * — a statement naming a DIFFERENT database is rejected — the
 * tx ends by running {@see commit()} / {@see rollback()} on the SAME owned connection, and the
 * combinator then {@see release()}s it EXACTLY ONCE.
 *
 * **Release ownership**: `commit`/`rollback` ONLY run the SQL — they do NOT release. The seam
 * combinator ({@see withTransactionDecided()}) is the SOLE owner of {@see release()}, calling it in a
 * `finally` so the owned connection is reset on EVERY path (success, body error, AND a
 * commit/rollback that itself throws — the leak the #78 self-release model missed). {@see release()}
 * is idempotent (a second call is a no-op).
 */
final class PdoTxConnection implements PositionalConnection
{
    private bool $released = false;
    /** The failure of a statement of the body, if one failed. */
    private ?\Throwable $failure = null;
    /** The last such failure, until {@see rolledBack()} has asked what it did. */
    private ?\PDOException $unasked = null;
    private bool $rolledBack = false;
    /** How many times {@see release()} actually ran its body (must be EXACTLY 1 over a tx lifetime). */
    private int $releaseCount = 0;
    /** The `destroy` flag of the effective release (null until released) — true ⇒ the poisoned path. */
    private ?bool $releasedDestroy = null;
    /** Whether a tx-control statement ran: until then nothing of this transaction is open. */
    private bool $begun = false;

    public function __construct(private readonly PdoConnection $conn)
    {
        $conn->tx = $this;
    }

    /** The number of effective releases (the leak-guard assertion: EXACTLY 1 on every tx path). */
    public function releaseCount(): int
    {
        return $this->releaseCount;
    }

    /** The `destroy` flag of the effective release (true ⇒ poisoned/destroyed; null ⇒ not released). */
    public function releasedDestroy(): ?bool
    {
        return $this->releasedDestroy;
    }

    /**
     * The connection, for as long as the transaction is open: a statement issued through a ctx kept after the
     * transaction ended would run outside any transaction.
     */
    private function open(): PdoConnection
    {
        if ($this->released) {
            throw new TransactionClosedError();
        }
        return $this->conn;
    }

    /**
     * Keep the failure `$error` of a statement of the body.
     *
     * @internal
     */
    public function failed(\Throwable $error): void
    {
        if (!$error instanceof \PDOException) {
            return;
        }
        // PostgreSQL answers every statement after the failed one with 25P02: the first is the cause.
        if ($this->failure === null || pdoErrorCodes($error)['sqlstate'] !== '25P02') {
            $this->failure = $error;
        }
        $this->unasked = $error;
        $this->conn->failed = true;
    }

    /** The failure of a statement of the body, or null when none failed. */
    public function failure(): ?\Throwable
    {
        return $this->failure;
    }

    /**
     * Did the database roll the transaction back with a statement that failed? Nothing is open on the connection then.
     * It is asked when the body goes on, never for a failure that leaves the body.
     */
    public function rolledBack(): bool
    {
        if ($this->unasked !== null) {
            [$error, $this->unasked] = [$this->unasked, null];
            $failure = $this->failure;
            $this->rolledBack = $this->conn->rolledBackBy($error);
            [$this->failure, $this->unasked, $this->conn->failed] = [$failure, null, $this->rolledBack];
        }
        return $this->rolledBack;
    }

    /** After a failure: will the database answer COMMIT with a rollback? */
    public function aborted(): bool
    {
        return $this->conn->aborted();
    }

    public function execute(string $sql, array $params): array
    {
        return $this->open()->execute($sql, $params);
    }

    public function rows(string $sql, array $params, array $columns): array
    {
        return $this->open()->rows($sql, $params, $columns);
    }

    public function namedRows(string $sql, array $params, ?array &$at): array
    {
        return $this->open()->namedRows($sql, $params, $at);
    }

    public function run(string $sql, array $params): RunInfo
    {
        return $this->open()->run($sql, $params);
    }

    /**
     * Run a tx-CONTROL statement (BEGIN / COMMIT / ROLLBACK / isolation `SET`) on the OWNED connection
     * via `exec()` (NOT a prepared statement) — byte-identical to the audited Phase A/B tx-control
     * path. This is the terminal the seam ({@see runControl()}) reaches for a runtime tx-control
     * statement, so a registered middleware observes it while the physical statement stays `exec()` on
     * the SAME owned connection. A failure propagates so the combinator releases with `destroy=true`
     * (a COMMIT/ROLLBACK that raised leaves the connection in an unknown state — it must not be reused).
     */
    public function control(string $sql): void
    {
        $this->open()->control($sql);
        $this->begun = true;
    }

    /**
     * Release the owned connection EXACTLY ONCE (idempotent). PHP's single `\PDO` is never dropped
     * mid-process (there is no pool to return to), so release RESETS the transactional state: if the
     * connection is `destroy`ed (a COMMIT/ROLLBACK that itself raised left an open tx) a best-effort
     * `ROLLBACK` clears it so the connection is not left poisoned with a dangling transaction — the
     * leak-guard the #78 audit fixed. Called by the combinator's `finally`; never inside
     * `commit`/`rollback`.
     */
    public function release(bool $destroy): void
    {
        if ($this->released) {
            return;
        }
        $this->released = true;
        $this->releaseCount++;
        $this->releasedDestroy = $destroy;
        if ($destroy && $this->begun) {
            // The connection may still be inside an open transaction (a raising commit/rollback).
            // Clear it best-effort so the single \PDO is not left poisoned for the rest of the process.
            // Not when BEGIN itself was refused: SQLite does so inside a transaction the application opened, which
            // PDO does not report before PHP 8.4 when it was opened with exec().
            try {
                $this->conn->control('ROLLBACK');
            } catch (\Throwable) {
                // Nothing more to do — the connection had no open tx (already committed/rolled back)
                // or is genuinely unusable; either way this is the single release point.
            }
        }
        $this->conn->tx = null;
        $this->conn->failed = false;
    }
}

// ── Middleware chain (§4) — the hook point (empty in Phase A) ──────────────────

/**
 * The ordered middleware chain a ctx carries (§4). {@see wrap()} folds the middlewares around
 * `$next` (the connection-resolve + execute terminal). An EMPTY chain is a pure passthrough — `wrap`
 * returns `$next($sql, $params)` verbatim, so an unregistered chain is byte-identical. ONE shape
 * serves both the read (`Rows`) and write (`RunInfo`) seams.
 *
 * ## Phase D (#96): the stack is resolved by a SOURCE at EACH `wrap`, not captured at construction
 *
 * The chain is built EITHER with a fixed stack (Phase A: `[]` ⇒ passthrough) OR — the Phase D
 * default the backward-compat factories now use — with a {@see MiddlewareStackSource} closure that
 * resolves the CURRENT SQL-level middlewares at wrap time. That mirrors the TS reference: a
 * middleware `registerMiddleware`'d AFTER the ctx was built (the normal register-then-query order)
 * is still seen, and the per-scope registry override ({@see withMiddlewareScope()}) is honored.
 * Empty source ⇒ still a byte-identical passthrough (the conformance/livedb runners register none).
 */
// @implements FR-902
// @implements FR-903
final class MiddlewareChain
{
    /**
     * The source of the CURRENT SQL-level middlewares, resolved at EACH {@see wrap()} (Phase D). A
     * ctx built with a fixed array wraps it in a constant source.
     *
     * @var callable():list<callable(string, list<mixed>, callable):mixed>
     */
    private $source;

    /**
     * @param list<callable(string, list<mixed>, callable):mixed>|callable():list<callable(string, list<mixed>, callable):mixed> $stackOrSource
     *        a FIXED stack (Phase A / a constant source) or a {@see MiddlewareStackSource} closure
     *        resolved at each `wrap` (Phase D — the ambient/per-scope registry).
     * @param bool $ambient the source is the ambient registry ({@see Context::ambientChain()}).
     */
    public function __construct(array|callable $stackOrSource = [], private readonly bool $ambient = false)
    {
        if (is_array($stackOrSource)) {
            $fixed = array_values($stackOrSource);
            $this->source = static fn (): array => $fixed;
        } else {
            $this->source = $stackOrSource;
        }
    }

    /** Is the chain empty RIGHT NOW (⇒ this `wrap` is a guaranteed passthrough)? */
    public function isEmpty(): bool
    {
        if ($this->ambient) {
            $registry = MiddlewareRegistryHolder::$scoped ?? MiddlewareRegistryHolder::$global;
            if ($registry === null || $registry->all() === []) {
                return true;
            }
        }
        return ($this->source)() === [];
    }

    /**
     * Fold the chain around `$next`, then invoke it. Empty ⇒ `$next($sql, $params)` verbatim. The
     * stack is resolved from the source at wrap time, then folded LAST→FIRST so index 0 (the
     * first-registered middleware) ends up the OUTERMOST wrapper (§order, the 5-language contract).
     *
     * @param list<mixed> $params
     * @param callable(string, list<mixed>):mixed $next
     */
    public function wrap(string $sql, array $params, callable $next): mixed
    {
        $stack = ($this->source)();
        if (count($stack) === 0) {
            return $next($sql, $params);
        }
        $fn = $next;
        for ($i = count($stack) - 1; $i >= 0; $i--) {
            $mw = $stack[$i];
            $inner = $fn;
            $fn = static fn (string $s, array $p): mixed => $mw($s, $p, $inner);
        }
        return $fn($sql, $params);
    }
}

// ── The ExecutionContext (§2 / §5) — ONE interface ────────────────────────────

/**
 * The execution context threaded through the central execute/run/runGuarded
 * seam in place of a raw `\PDO`. It carries the
 * connection provider (the primary driver + an optional pinned tx connection), the middleware chain,
 * and derives a tx-scoped ctx via {@see withConnection()}.
 *
 * ctx propagation (§3) is via an **explicit argument** — PHP has no AsyncLocalStorage / contextvars,
 * so the ctx is threaded down every call rather than stored ambiently. A transaction pins its owned
 * connection into a derived ctx and passes THAT ctx to the body.
 *
 * NOT `final`: `connectionFor` is the sanctioned extension point — B/C/D subclass it to add
 * reader/writer split (§3-2/3) + named-DB routing (§3-4) without touching the seam, and the #79
 * atomicity mutation proof subclasses it to mis-route a tx write (proving the ownership assertion has
 * teeth). Phase A's own resolution is the single-DB / tx-owned case below.
 */
class ExecutionContext
{
    /**
     * The runtime's transaction is open on this ctx, and the ctx is not read-only: with no read-only scope around it a
     * write is allowed, and {@see checkWriteAllowed()} has nothing to decide.
     *
     * @internal
     */
    public readonly bool $writable;

    /**
     * @param Connection|null $pinned the pinned tx connection (present ⇒ tx-scoped ctx; every statement
     *        of the tx's own database (an unnamed one, or one naming that database) resolves it).
     * @param bool $readOnly the READ-ONLY marker (Phase B / #85 write=tx guard — mirror v1 `withWriter` /
     *        the TS `withReadOnly` ALS marker / rust/go/py `read_only`): a write in a read-only-scoped ctx
     *        is REJECTED ({@see WriteInReadOnlyContextError}). Derived via {@see withReadOnly()}.
     */
    public function __construct(
        private readonly PdoDriver $driver,
        public readonly MiddlewareChain $middleware,
        private readonly ?Connection $pinned = null,
        private readonly bool $readOnly = false,
    ) {
        $this->writable = $pinned !== null && !$readOnly;
    }

    /** The primary driver (the non-tx provider; the tx path never fans out on PHP's single \PDO). */
    public function driver(): PdoDriver
    {
        return $this->driver;
    }

    /**
     * The identity a transaction pinned for this ctx is keyed by ({@see TxAmbient}): the single `\PDO` its
     * transactions open on. Every ctx over that `\PDO` — each {@see Context::forPdo()} of it, every
     * derivation — shares that connection and so its transaction; a ctx over another `\PDO` does not.
     */
    public function pinOwner(): object
    {
        return $this->driver->pdo();
    }

    /**
     * The `\PDO` a write naming the database `$db` runs on outside a transaction of the runtime.
     *
     * @internal
     */
    public function writerPdo(?string $db): \PDO
    {
        return $this->driver->pdo();
    }

    /** Is this a tx-scoped ctx (a pinned connection is present)? */
    public function inTransaction(): bool
    {
        return $this->pinned !== null;
    }

    /**
     * The pinned tx connection (present ⇒ tx-scoped ctx; every statement of the tx's own database (an unnamed one, or one naming that database) 
     * resolves it), or `null`. The sanctioned accessor for the {@see connectionFor()} extension point
     * (Phase C: the routing subclass {@see RoutingExecutionContext} reads it so STEP 1 — the tx pin — is
     * resolved BEFORE reader/writer/named-DB routing, and a statement naming a DIFFERENT database than
     * the transaction opened on is rejected there rather than routed). Protected: only a ctx subclass resolving
     * `connectionFor` needs it.
     */
    protected function pinnedConnection(): ?Connection
    {
        return $this->pinned;
    }

    /**
     * Is this a READ-ONLY-scoped ctx (Phase B / #85 write=tx guard)? A write here is REJECTED
     * ({@see WriteInReadOnlyContextError}). Derived via {@see withReadOnly()}.
     */
    public function readOnly(): bool
    {
        return $this->readOnly;
    }

    /**
     * Derive a READ-ONLY-scoped ctx (mirror v1 `withWriter` / the TS `withReadOnly` / rust/go/py
     * `with_read_only`): reads are allowed, but ANY write funneled through the GUARDED write seam
     * ({@see runGuarded()}) is rejected with
     * {@see WriteInReadOnlyContextError}. A tx-scoped ctx INHERITS its pinned connection + driver +
     * middleware; a transaction() opened inside a read-only scope stays read-only (v1 parity).
     */
    public function withReadOnly(): ExecutionContext
    {
        return new ExecutionContext($this->driver, $this->middleware, $this->pinned, true);
    }

    /**
     * The pool a transaction of this ctx checks its connection out of ({@see withTransactionConnection()}), or
     * `null` when it has none: one `\PDO`, with no session config.
     */
    public function transactionPool(): ?PdoPool
    {
        return null;
    }

    /**
     * Resolve WHICH connection a statement runs on (§3): the tx-owned (pinned) connection, for every
     * statement of the tx's own database (a statement naming a DIFFERENT database is rejected); else the primary driver's connection. The reader/writer split and the named-DB registry live on the ROUTED
     * ctx ({@see RoutingExecutionContext}), so a statement that NAMES a database has nowhere to go here —
     * inside a transaction or out of it — and is LOUD, exactly as an unregistered name is on the routed
     * ctx ({@see ConnectionRegistry::pairFor()}). Running it on the primary connection instead would
     * execute it against a DIFFERENT database than its model declares, silently (#217).
     */
    public function connectionFor(StatementIntent $intent): Connection
    {
        // STEP 1: the tx-owned (pinned) connection, for every statement of the tx's own database — a statement
        // naming a DIFFERENT database is rejected, because it cannot be honored on the pin, so it is LOUD
        // rather than silently run there ({@see assertTxDbAgrees()}). This ctx holds ONE connection and no registry, so the
        // transaction opened on the default: every named statement disagrees.
        if ($this->pinned !== null) {
            assertTxDbAgrees($intent->db, null);
            return $this->pinned;
        }
        if ($intent->db !== null) {
            assertRoutableNamedDb($intent->db, 'a single-connection (non-routed) execution context');
        }
        return $this->driver->conn;
    }

    /**
     * Derive a tx-scoped ctx pinning `$conn` (every statement of the tx's own database (an unnamed one, or one naming that database) 
     * resolves it while `$tx` is true). The
     * derived ctx shares the primary driver + middleware chain. The PHP analogue of the TS
     * `withConnection(conn, tx)` / go `WithTxConnection` / rust `with_tx_connection` / python
     * `with_connection`.
     */
    public function withConnection(Connection $conn, bool $tx): ExecutionContext
    {
        // A tx-scoped ctx INHERITS the read-only marker: a transaction() opened inside a read-only
        // scope is still read-only (v1 parity — withWriter reads never mutate).
        return new ExecutionContext($this->driver, $this->middleware, $tx ? $conn : null, $this->readOnly);
    }
}

/**
 * What a statement needs from the connection provider (§3): whether it writes (so it must go to a
 * writer / the tx-owned connection, never a read replica), an optional named DB (multi-DB routing,
 * Phase B), and whether it is a tx-CONTROL statement (Phase D #96 — BEGIN/COMMIT/ROLLBACK/isolation-SET
 * vs. a data write). Phase A resolves only `write` (tx-owned vs. primary) and ignores `db` (single DB);
 * the fields are in the contract now so B/C/D extend the resolver — not the seam.
 */
final class StatementIntent
{
    /**
     * @param bool $write   the statement mutates (⇒ writer / tx-owned connection, never a read replica).
     * @param string|null $db named-DB routing key (multi-DB, Phase B); null ⇒ the primary DB.
     * @param bool $control  the statement is tx-control (BEGIN/COMMIT/ROLLBACK/isolation-SET), NOT a data
     *        write (Phase D #96). A `connectionFor` resolver that mis-routes DATA writes (e.g. a
     *        reader/writer split, or the atomicity mutation fixture) can distinguish it: tx-control must
     *        stay on the SAME owned tx connection that BEGAN the transaction (the default resolver already
     *        returns the pinned conn for every statement of the tx's own database — this flag lets a custom
     *        resolver honor the same invariant).
     */
    public function __construct(
        public readonly bool $write = false,
        public readonly ?string $db = null,
        public readonly bool $control = false,
    ) {
    }

    /** A read intent (write=false, primary DB). */
    public static function read(): StatementIntent
    {
        return READ_INTENT;
    }

    /** A write intent (write=true, primary DB). */
    public static function write(): StatementIntent
    {
        return WRITE_INTENT;
    }

    /** A tx-CONTROL intent (write=true so it resolves the tx-owned connection; `control` tagged). */
    public static function control(): StatementIntent
    {
        return CONTROL_INTENT;
    }
}

/** The intent of a read, of a write, and of tx-control, on the default database. */
const READ_INTENT = new StatementIntent(false);
const WRITE_INTENT = new StatementIntent(true);
const CONTROL_INTENT = new StatementIntent(true, null, true);

// ── The central seam (§2) — the ONLY place SQL meets a connection ─────────────

/**
 * Central READ seam: ① middleware chain, ② resolve the connection, ③ execute. Every read (primary
 * read node, relation batch, tx-body SELECT/RETURNING) funnels through here.
 *
 * @param list<mixed> $params
 * @return list<\stdClass>
 */
function execute(ExecutionContext $ctx, string $sql, array $params, ?StatementIntent $intent = null): array
{
    $intent ??= StatementIntent::read();
    $conn = $ctx->connectionFor($intent);
    /** @var list<\stdClass> */
    return $ctx->middleware->wrap($sql, $params, static fn (string $s, array $p): array => $conn->execute($s, $p));
}

/**
 * `\stdClass` rows in the order of `$columns`. A row without one of them gets {@see AbsentColumn} there,
 * which the field read ({@see Field}) reports as a missing field.
 *
 * @param list<\stdClass> $rows
 * @param list<string> $columns
 * @return list<list<mixed>>
 */
function positionalRows(array $rows, array $columns): array
{
    $out = [];
    foreach ($rows as $row) {
        $values = [];
        foreach ($columns as $column) {
            $values[] = $row->{$column} ?? (property_exists($row, $column) ? null : AbsentColumn::Value);
        }
        $out[] = $values;
    }
    return $out;
}

/**
 * {@see positionalRows()} with the columns the first row has.
 *
 * @param list<\stdClass> $rows
 * @param array<string, int>|null $at
 * @return list<list<mixed>>
 */
function positionalNamedRows(array $rows, ?array &$at): array
{
    $columns = $rows === [] ? [] : array_keys(get_object_vars($rows[0]));
    $at = array_flip($columns);
    return positionalRows($rows, $columns);
}

/**
 * Central WRITE seam: ① middleware chain, ② resolve the connection, ③ run. Every data-mutating write
 * funnels through here. Runtime tx-control (BEGIN/COMMIT/ROLLBACK/isolation-SET) funnels through the
 * sibling {@see runControl()} seam (its terminal is `exec()`, not a prepared statement) — both are
 * middleware-visible (Phase D #96).
 *
 * @param list<mixed> $params
 */
function run(ExecutionContext $ctx, string $sql, array $params, ?StatementIntent $intent = null): RunInfo
{
    $intent ??= StatementIntent::write();
    $conn = $ctx->connectionFor($intent);
    if ($ctx->middleware->isEmpty()) {
        return $conn->run($sql, $params);
    }
    /** @var RunInfo */
    return $ctx->middleware->wrap($sql, $params, static fn (string $s, array $p): RunInfo => $conn->run($s, $p));
}

/**
 * Central TX-CONTROL seam (Phase D #96, owner option A): route a runtime tx-control statement
 * (BEGIN / COMMIT / ROLLBACK / isolation `SET`) THROUGH the middleware chain, resolving the SAME
 * pinned tx connection, then issue it via the connection's `control()` (`exec()`) terminal. So a
 * registered SQL-level middleware OBSERVES the runtime BEGIN/COMMIT/ROLLBACK — full parity with the TS
 * reference that routes them through `run`/`runAsync` — while the physical statement stays byte-identical
 * to the audited Phase A/B `$pdo->exec('BEGIN')` path (a prepared tx-control statement is unreliable on
 * live PG/MySQL). Intent is `write` so it resolves the pinned tx connection (STEP 1 of `connectionFor`);
 * it is NOT run through the write=tx GUARD ({@see runGuarded()}) — tx-control is the machinery that
 * OPENS the very scope the guard checks, never a user write (guard-exempt, mirror the TS `runAsync`).
 *
 * @return bool did it run? A middleware can answer in its place.
 */
function runControl(ExecutionContext $ctx, string $sql): bool
{
    $conn = $ctx->connectionFor(CONTROL_INTENT);
    if ($ctx->middleware->isEmpty()) {
        $conn->control($sql);
        return true;
    }
    $ran = false;
    $ctx->middleware->wrap($sql, [], static function (string $s, array $p) use ($conn, &$ran): RunInfo {
        $conn->control($s);
        $ran = true;
        // The chain terminal returns a uniform RunInfo (tx-control affects no reportable rows); the
        // combinator ignores the value — it only needs the middleware to have SEEN the statement.
        return new RunInfo(0, 0);
    });
    return $ran;
}

// ── Backward-compat wrappers (§6) ──────────────────────────────────────────────

/**
 * Backward-compat factory (§6) + the raw-`\PDO`-or-ctx coercion the public entry points accept, so
 * every existing caller (conformance / livedb / bench / unit) that threads a raw `\PDO` keeps working
 * byte-identically while the ctx-threaded internals funnel every SQL through the seam.
 */
final class Context
{
    /**
     * The ambient-sourced middleware chain (Phase D): its stack is resolved at EACH `wrap` from the
     * CURRENT scope's registry ({@see activeSqlMiddlewares()}), so a middleware registered AFTER a ctx
     * is built (the normal register-then-query order) is seen, and a per-scope registry override
     * ({@see withMiddlewareScope()}) is honored. When NO middleware is registered the source resolves
     * to `[]` and the chain is a byte-identical passthrough (Phase A behavior — the conformance/livedb
     * runners register none). A single shared instance suffices: it holds no per-ctx state, only the
     * ambient source closure.
     */
    private static ?MiddlewareChain $ambientChain = null;

    /** The shared ambient-sourced middleware chain (Phase D — resolves the registry at wrap time). */
    public static function ambientChain(): MiddlewareChain
    {
        return self::$ambientChain ??= new MiddlewareChain(
            static fn (): array => activeSqlMiddlewares(),
            ambient: true,
        );
    }

    /**
     * **Backward-compat wrapper (§6).** Wrap a raw `\PDO` in a thin {@see ExecutionContext}: reader =
     * writer = the same PDO, the AMBIENT-sourced middleware chain (Phase D — empty ⇒ byte-identical
     * passthrough), a single DB, no pinned tx connection. Existing callers keep working
     * **byte-identically** when no middleware is registered — the seam is a pure passthrough to
     * `$pdo->prepare(...)->execute()`; a registered SQL-level middleware ({@see registerMiddleware()})
     * intercepts every statement. The PHP analogue of the TS `contextForDriver` / rust `for_driver` /
     * go `ContextForDB` / python `context_for_driver`.
     */
    public static function forPdo(\PDO $pdo): ExecutionContext
    {
        return new ExecutionContext(new PdoDriver($pdo), self::ambientChain(), null);
    }

    /**
     * Accept EITHER a raw `\PDO` (wrap it via {@see forPdo()} — the byte-identical backward-compat
     * path) OR an already-built {@see ExecutionContext} (pass through). The leaf transport binding
     * ({@see Leaves::withTransport()}) takes this
     * union so every existing raw-`\PDO` caller keeps working while the internals thread a ctx.
     */
    public static function of(\PDO|ExecutionContext $pdoOrCtx): ExecutionContext
    {
        return $pdoOrCtx instanceof ExecutionContext ? $pdoOrCtx : self::forPdo($pdoOrCtx);
    }
}

// ── The per-execution-ownership transaction (§3) — the concurrent-tx fix ──────

/**
 * The body's decision about how to end the transaction — so a body can legitimately ROLLBACK and
 * STILL return a value (the gate short-circuit: a failed gate rolls back but is NOT an error, it
 * returns `committed:false`). A thrown exception from the body always rolls back + re-raises.
 */
final class TxDecision
{
    public function __construct(
        public readonly bool $rollback,
        public readonly mixed $value,
    ) {
    }
}

/** The COMMIT decision (the tx's owned connection commits, then `$value` returns). */
function commit(mixed $value): TxDecision
{
    return new TxDecision(false, $value);
}

/**
 * The (non-error) ROLLBACK decision (the tx's owned connection rolls back, then `$value` returns — a
 * legitimate gate short-circuit).
 */
function rollbackWith(mixed $value): TxDecision
{
    return new TxDecision(true, $value);
}

/**
 * Run `$body` inside a transaction with **per-execution connection ownership** (§3, the concurrent-tx
 * fix). The general form: `$body` decides COMMIT vs ROLLBACK (see {@see TxDecision}); a thrown
 * exception from `$body` always rolls back and re-raises.
 *
 *   0. NESTED: a transaction already open on `$ctx`'s owner ({@see outerTransaction()}) is JOINED —
 *      `$body` runs on the outer's tx ctx with no new connection and no BEGIN/COMMIT, so the inner body
 *      is part of the outer physical transaction (an inner error propagates and rolls back the WHOLE
 *      tx). The envelope is the outer's: `$before`/`$after` are not issued, and a ROLLBACK decision
 *      returns its value without rolling the outer back — the outer decides its own COMMIT/ROLLBACK
 *      (the TS `withTransactionAsync` ignores a nested `rollbackOnly`; go `TransactionDecided` returns a
 *      nested gate rollback's value the same way). Mirrors v1 `DBModel.transaction` :2794-2797;
 *   1. acquire ONE connection via {@see PdoDriver::beginTx()} — a {@see PdoTxConnection} (the tx's
 *      exclusive connection; BEGIN issued on it), the PHP analogue of v1 `PoolTransaction`;
 *   2. pin it into a tx-scoped {@see ExecutionContext} passed EXPLICITLY to `$body` so EVERY statement
 *      `$body` issues of the tx's own database resolves THAT connection via the seam — never a fresh one,
 *      and a statement naming a DIFFERENT database is rejected instead;
 *   3. run `$body($txCtx)` → COMMIT / ROLLBACK on the OWNED connection per the returned decision; on
 *      any thrown exception ROLLBACK (best-effort) and re-raise;
 *   4. **release the owned connection EXACTLY ONCE in a `finally`** (the SOLE releaser — the
 *      {@see PdoTxConnection} never self-releases). It is reset on the clean paths, and cleared
 *      (best-effort ROLLBACK) when poisoned — a body error, OR a COMMIT/ROLLBACK that itself threw
 *      (rare but real: a deferred-constraint violation at COMMIT). Without this `finally` a throwing
 *      COMMIT would leave the single `\PDO` stuck inside an open transaction — the #78 audit defect.
 *
 * `$before` / `$after` carry the per-transaction isolation prelude (Phase B / #85 —
 * {@see \LiteDbModel\Runtime\isolationPrelude()}): MySQL's `SET` runs pre-BEGIN, PG's post-BEGIN.
 * Empty ⇒ a bare `BEGIN` (byte-identical to the Phase A path).
 *
 * The tx-scoped ctx is ALSO pinned as the AMBIENT context of its owner ({@see TxAmbient}) for the
 * duration of `$body` — so an operation issued INSIDE the body on a ctx of the same owner (a leaf bound
 * to the outer ctx) still detects the tx via {@see currentContext()} and JOINs it, while a ctx of
 * another owner does not. This is the PHP analogue of the TS `runWithPinnedAsyncConnection(owner, …)`
 * (PHP is 1-req-1-process, so a process-scoped holder is the honest single-threaded equivalent).
 *
 * @param callable(ExecutionContext):TxDecision $body
 * @param list<string> $before isolation statements run BEFORE `BEGIN` (MySQL SET)
 * @param list<string> $after  isolation statements run AFTER `BEGIN` (PG SET)
 */
// @implements FR-303
function withTransactionDecided(ExecutionContext $ctx, callable $body, array $before = [], array $after = []): mixed
{
    return withTransactionConnection($ctx, static fn (): mixed => transactionAttempt($ctx, $body, $before, $after, 0));
}

/**
 * Run `$transaction` with the connection it opens on checked out of `$ctx`'s pool, once: the pool applies its
 * session config before the transaction and resets it after, whatever number of attempts it makes. A nested
 * transaction runs on the outer's connection, and a ctx without a pool has no session config, so both run as
 * they are. A transaction the application opened on its own `\PDO` is not one to join: `BEGIN` would commit it on
 * MySQL, and the end of this one would end it on PostgreSQL.
 *
 * With `$reconnect`, a connection that turns out to be lost when the pool applies its session config — nothing of the
 * transaction was sent yet — is replaced once.
 *
 * @internal
 * @param callable(): mixed $transaction
 */
function withTransactionConnection(ExecutionContext $ctx, callable $transaction, bool $reconnect = false): mixed
{
    if (outerTransaction($ctx) !== null) {
        return $transaction();
    }
    if ($ctx->driver()->pdo()->inTransaction() && answers($ctx->driver()->connection())) {
        throw new \LogicException('transaction(): the connection already has a transaction open, which transaction() did not start');
    }
    $pool = $ctx->transactionPool();
    if ($pool === null) {
        return $transaction();
    }
    try {
        $conn = $pool->acquire();
    } catch (\Throwable $e) {
        if (!$reconnect || !isConnectionError($e) || !$pool->backingDriver()->reconnect()) {
            throw $e;
        }
        $conn = $pool->acquire();
    }
    try {
        $result = $transaction();
    } catch (\Throwable $e) {
        $pool->release($conn, true);
        throw $e;
    }
    $pool->release($conn, false);
    return $result;
}

/**
 * Does the connection answer? PDO goes on reporting the transaction that was open on a connection that is lost, and on
 * PostgreSQL one that never was.
 *
 * @internal
 */
function answers(PdoConnection $conn): bool
{
    try {
        $conn->execute('SELECT 1', []);
        return true;
    } catch (\Throwable) {
        return false;
    }
}

/**
 * One attempt of {@see withTransactionDecided()}, on the connection {@see withTransactionConnection()} checked
 * out. `$checkAttempts` is {@see PdoDriver::beginTx()}'s.
 *
 * @internal
 * @param callable(ExecutionContext):TxDecision $body
 * @param list<string> $before
 * @param list<string> $after
 */
// @implements FR-403, FR-405
// @implements FR-310
function transactionAttempt(ExecutionContext $ctx, callable $body, array $before, array $after, int $checkAttempts): mixed
{
    // NESTED-TX JOIN (mirror the TS withTransactionAsync / v1 :2794): already inside a tx on this ctx's
    // owner ⇒ join the outer. No new connection, no BEGIN/COMMIT, and the decision is the outer's.
    $outer = outerTransaction($ctx);
    if ($outer !== null) {
        return $body($outer)->value;
    }

    // Acquire the owned tx connection handle — NO SQL issued yet (Phase D #96): the prelude + BEGIN are
    // issued THROUGH the seam below, on the pinned connection, so a middleware observes them.
    $tx = $ctx->driver()->beginTx($checkAttempts);
    $txCtx = $ctx->withConnection($tx, true);

    // `destroy` starts true: the connection is only proven clean once a COMMIT/ROLLBACK completes
    // without throwing. ANY failure below (body error, or a commit/rollback that itself throws)
    // leaves it true ⇒ the finally clears the poisoned connection instead of leaving an open tx.
    $destroy = true;
    // Pin the tx-scoped ctx as the AMBIENT context of its owner for the body's duration (restored on
    // exit) so an operation issued inside `$body` on the outer ctx still JOINs this tx via currentContext().
    // Set BEFORE issuing BEGIN so a middleware observing BEGIN sees a consistent in-tx ambient state.
    $prevAmbient = TxAmbient::set($txCtx);
    try {
        // The isolation prelude + BEGIN, issued THROUGH the seam (middleware-visible) on the pinned
        // owned connection. Ordering preserved from Phase A/B: MySQL `SET` (`$before`) runs pre-BEGIN
        // (it scopes the NEXT tx), PG `SET` (`$after`) runs post-BEGIN (a valid first in-tx statement).
        // Empty ⇒ a bare `BEGIN`. A failure here (e.g. a nested BEGIN) leaves destroy=true ⇒ the finally
        // clears + the exception propagates (the handle is still released EXACTLY once).
        foreach ($before as $sql) {
            runControl($txCtx, $sql);
        }
        runControl($txCtx, 'BEGIN');
        foreach ($after as $sql) {
            runControl($txCtx, $sql);
        }

        try {
            $decision = $body($txCtx);
        } catch (\Throwable $e) {
            // A body error rolls back (BEST-EFFORT, through the seam) then re-raises the ORIGINAL
            // failure. A rollback that itself throws must NOT mask the body error — swallow it but keep
            // destroy=true so the finally clears the connection. A clean rollback ⇒ proven clean.
            try {
                rollBack($txCtx, $tx);
                $destroy = false;
            } catch (\Throwable) {
                // poisoned; destroy stays true. The original body error surfaces via the re-throw.
            }
            throw $e;
        }
        if ($decision->rollback) {
            // A legitimate non-error rollback (e.g. a gate short-circuit): roll back, return the value.
            rollBack($txCtx, $tx);
            $destroy = false;
            return $decision->value;
        }
        // The body handled the failure of a statement and returned; the transaction may be gone with it.
        $failure = $tx->failure();
        if ($failure !== null && $tx->rolledBack()) {
            $destroy = false;
            throw new TransactionRolledBackError($failure);
        }
        $aborted = $failure !== null && $tx->aborted();
        if (!runControl($txCtx, 'COMMIT')) {
            $tx->control('ROLLBACK'); // the connection must not go on with the transaction open
        }
        $destroy = false;
        if ($aborted) {
            throw new TransactionRolledBackError($failure, savepoint: true);
        }
        return $decision->value;
    } finally {
        // Restore the prior ambient BEFORE releasing (symmetric unwinding), then the SINGLE release
        // point — runs on every path (success, body error, throwing commit/rollback).
        TxAmbient::restore($prevAmbient);
        $tx->release($destroy);
    }
}

/**
 * ROLLBACK. After the database did it already, SQLite refuses one, on a connection that is fine.
 *
 * @internal
 */
function rollBack(ExecutionContext $txCtx, PdoTxConnection $tx): void
{
    try {
        if (!runControl($txCtx, 'ROLLBACK')) {
            $tx->control('ROLLBACK');
        }
    } catch (\Throwable $e) {
        if (isConnectionError($e) || !$tx->rolledBack()) {
            throw $e;
        }
    }
}

// ── ctx propagation (§3) — the PHP-idiomatic ambient holder ────────────────────

/**
 * The AMBIENT (process-scoped) tx {@see ExecutionContext} holder — the PHP analogue of the TS
 * `AsyncLocalStorage` / python's `contextvars.ContextVar` (§3 table). PHP is 1-request-1-process
 * (no threads, no async continuation), so a process-scoped holder is the honest, race-free
 * equivalent: there is no concurrent execution scope to leak into.
 *
 * The pins are KEYED BY OWNER ({@see ExecutionContext::pinOwner()}), exactly as the TS store is a map
 * keyed by the execution context (`asyncCtxStore`, 010a3fb): one process can hold several independent
 * contexts (one database per tenant), and a transaction pinned for one of them is not the transaction
 * of another. {@see withTransactionDecided()} pins the tx-scoped ctx under its owner for the body's
 * duration and restores the prior pins on exit; a lookup ({@see currentContext()}) answers only for
 * the owner of the ctx it is given.
 *
 * The key is the owner's `spl_object_id`. The pinned ctx references its owner, so the owner is alive
 * — and its id cannot be reused — for as long as the pin is in the map.
 */
final class TxAmbient
{
    /** @var array<int, ExecutionContext> the pinned ctx per owner, keyed by the owner's object id. @internal */
    public static array $pins = [];
    /** THIS scope and every one inside it are read-only: {@see checkWriteAllowed()} refuses a write. @internal */
    public static bool $readOnly = false;

    /** Pin `$ctx` under its owner, in a read-only scope when it is read-only; return the PRIOR state (for symmetric restore). */
    public static function set(ExecutionContext $ctx): array
    {
        $prev = [self::$pins, self::$readOnly];
        self::$pins[spl_object_id($ctx->pinOwner())] = $ctx;
        self::$readOnly = self::$readOnly || $ctx->readOnly();
        return $prev;
    }

    /**
     * Restore the state {@see set()} returned (the `finally`-side unwind).
     *
     * @param array{array<int, ExecutionContext>, bool} $prev
     */
    public static function restore(array $prev): void
    {
        [self::$pins, self::$readOnly] = $prev;
    }

    /** The ctx pinned for `$ctx`'s owner in THIS scope, or `null`. */
    public static function for(ExecutionContext $ctx): ?ExecutionContext
    {
        return self::$pins[spl_object_id($ctx->pinOwner())] ?? null;
    }
}

/**
 * The ctx pinned for `$ctx`'s owner in THIS execution scope (a tx-scoped ctx inside a
 * {@see withTransactionDecided()} body, or a ctx {@see runWithPinnedContext()} pinned), or `null`. A
 * callee handed the outer ctx resolves the tx-owned connection through it; a ctx with another owner
 * never sees it. The PHP analogue of the TS `currentPinnedAsyncConnection(owner)`.
 */
function currentContext(ExecutionContext $ctx): ?ExecutionContext
{
    return TxAmbient::for($ctx);
}

/**
 * The transaction already open on `$ctx`'s owner in THIS execution scope, or `null`. A transaction
 * opened inside it JOINS it; a statement on `$ctx` runs on its connection.
 */
function outerTransaction(ExecutionContext $ctx): ?ExecutionContext
{
    if (TxAmbient::$pins === []) {
        return null;
    }
    $pinned = currentContext($ctx);
    return $pinned !== null && $pinned->inTransaction() ? $pinned : null;
}

/**
 * Run `$fn` with `$ctx` pinned as the ambient ctx of its owner for THIS scope (restored on exit). Every
 * {@see currentContext()} for that owner inside `$fn` returns `$ctx`. The PHP analogue of python's
 * `run_with_pinned_context` — used by the read-only guard test to pin a derived read-only ctx around
 * a nested write.
 *
 * @param callable():mixed $fn
 */
function runWithPinnedContext(ExecutionContext $ctx, callable $fn): mixed
{
    $prev = TxAmbient::set($ctx);
    try {
        return $fn();
    } finally {
        TxAmbient::restore($prev);
    }
}

// ── The write=tx GUARD seam (Phase B / #85) ────────────────────────────────────

/** Is THIS execution scope read-only ({@see withWriter()}, or a pinned read-only ctx)? */
function ambientReadOnly(): bool
{
    return TxAmbient::$readOnly;
}

/**
 * May a write run on `$ctx`? The ONE decision of every declared write — a generated module's and
 * {@see runGuarded()}'s — made before its SQL, its middleware and its connection.
 *
 * In a read-only scope it throws {@see WriteInReadOnlyContextError}. With no transaction open on `$ctx` it throws
 * {@see WriteOutsideTransactionError}: one that is open on another ctx is not this write's. A transaction the
 * application began on the `\PDO` it handed over counts, since the application decides how it ends.
 *
 * @param string|null $db the database the write names
 */
// @implements FR-305, FR-306
function checkWriteAllowed(ExecutionContext $ctx, ?string $operation = null, ?string $model = null, ?string $db = null): void
{
    if (TxAmbient::$readOnly || $ctx->readOnly()) {
        throw new WriteInReadOnlyContextError($operation, $model);
    }
    if (!$ctx->inTransaction() && outerTransaction($ctx) === null && !$ctx->writerPdo($db)->inTransaction()) {
        throw new WriteOutsideTransactionError($operation, $model);
    }
}

/**
 * GUARDED write seam (mirror the TS `runGuarded` / go `RunGuarded` / py `run_guarded`): {@see run()} for a
 * DATA-mutating statement {@see checkWriteAllowed()} allows, on the transaction open on `$ctx`'s owner. Tx-control
 * statements (BEGIN/COMMIT/ROLLBACK/SET) are NOT guarded — the tx runtime issues them to OPEN the very transaction
 * the guard looks for.
 *
 * @param list<mixed> $params
 */
function runGuarded(ExecutionContext $ctx, string $sql, array $params, string $operation, ?string $model = null): RunInfo
{
    checkWriteAllowed($ctx, $operation, $model);
    return run(outerTransaction($ctx) ?? $ctx, $sql, $params, StatementIntent::write());
}

// ── The PUBLIC user-controlled transaction boundary (Phase B-core / #86, PHP) ──

/**
 * **The public user-controlled transaction boundary** (#85, PHP port of the TS `transaction` / rust
 * `transaction` / go `Transaction` / python `transaction`) — the REAL transaction feature v2 was
 * missing. `transaction($ctx, $fn, $options?, $dialectName?)` opens ONE boundary the caller wraps
 * around MULTIPLE arbitrary operations so they commit or roll back TOGETHER:
 *
 * ```php
 * transaction($ctx, function () {
 *     runGuarded($ctx, $aSql, $aArgs, 'WRITE', $aModel);  // ← every op inside JOINS this
 *     runGuarded($ctx, $bSql, $bArgs, 'WRITE', $bModel);  //    ONE boundary: one conn,
 * }, new TransactionOptions(isolation: IsolationLevel::Serializable));  //  one BEGIN…COMMIT, all-or-nothing
 * ```
 *
 * ## What it does (v1 `DBModel.transaction` :2787 parity, on the SCP seam)
 *
 * It acquires ONE owned connection ({@see PdoDriver::beginTx()} with the isolation prelude), pins it
 * into a tx-scoped {@see ExecutionContext} propagated via the AMBIENT holder ({@see TxAmbient}), runs
 * `$fn`, then COMMITs (or ROLLBACKs on a body error / `$options->rollbackOnly`), with the #81 retry
 * loop (deadlock / serialization / connection error) wrapped around the WHOLE boundary — a FRESH
 * owned connection per attempt.
 *
 * ## The ambient-tx JOIN — how operations participate (the core #86 fix; PHP = ambient holder)
 *
 * `$fn` takes NO connection argument. Instead the pinned tx ctx lives in the ambient holder
 * ({@see currentContext()}). Every operation `$fn` issues — a write via the guarded write seam
 * ({@see runGuarded()}), a read via the read seam — detects that ambient pinned ctx and runs
 * its statements on THAT connection **without opening its own BEGIN/COMMIT** (the nested-join). So N
 * operations inside one `transaction($fn)` produce exactly ONE BEGIN + ONE COMMIT on ONE connection.
 * Outside a `transaction($fn)` the ambient pin is absent, so a bare guarded write's guard fires
 * ({@see WriteOutsideTransactionError}).
 *
 * NESTED `transaction()` joins the outer through {@see withTransactionDecided()} (one physical
 * BEGIN/COMMIT; an inner error rolls back the WHOLE tx). Isolation/retry/rollbackOnly options on a
 * nested call are IGNORED (the outer owns them; an isolation level SQLite cannot honor is still
 * rejected before anything runs). Mirrors v1 `DBModel.transaction` :2794-2797.
 *
 * @param callable():mixed $fn
 */
// @implements FR-304
function transaction(
    ExecutionContext $ctx,
    callable $fn,
    ?TransactionOptions $options = null,
    string $dialectName = 'postgres',
): mixed {
    $opts = $options ?? DEFAULT_TRANSACTION_OPTIONS;

    // Validate + build the isolation prelude BEFORE acquiring a connection (fail-closed: SQLite + a
    // level is a hard error; an unsupported isolation must not open a tx it can't honor).
    [$before, $after] = isolationPrelude($dialectName, $opts->isolation);
    return withTransactionConnection($ctx, static fn (): mixed => transactionAttempts($ctx, $fn, $opts, $before, $after), $opts->retryOnError && $opts->retryLimit > 1);
}

/**
 * The retry loop of {@see transaction()}.
 *
 * @internal
 * @param callable():mixed $fn
 * @param list<string> $before
 * @param list<string> $after
 */
function transactionAttempts(ExecutionContext $ctx, callable $fn, TransactionOptions $opts, array $before, array $after): mixed
{
    // A retry re-runs the body on a FRESH connection, which only a transaction this call opens has. A
    // call nested in a transaction already open on this ctx's owner JOINS it (withTransactionDecided):
    // its failure is the outer transaction's, so it is not re-run inside that failed transaction.
    $retryLimit = 1;
    if ($opts->retryOnError && outerTransaction($ctx) === null) {
        $retryLimit = $opts->retryLimit >= 1 ? $opts->retryLimit : 1;
    }

    $attempt = 0;
    // Set when the previous attempt failed with a connection error: this attempt then runs only on a
    // connection that passed a probe, at most $retryLimit tried ({@see PdoDriver::beginTx()}).
    $checkAttempts = 0;
    while (true) {
        $attempt++;
        // ONE attempt on a FRESH owned connection. `$fn` reads the pinned tx ctx from the ambient
        // holder (TxAmbient::set inside transactionAttempt), so every op JOINs this one connection.
        $bodyReturned = false;
        $body = static function (ExecutionContext $txCtx) use ($fn, $opts, &$bodyReturned): TxDecision {
            $value = $fn();
            $bodyReturned = true;
            // rollbackOnly (dry-run): ROLLBACK but still return the body value — no committed change.
            return $opts->rollbackOnly ? rollbackWith($value) : commit($value);
        };

        try {
            return transactionAttempt($ctx, $body, $before, $after, $checkAttempts);
        } catch (WriteRefusedError $e) {
            // A guard rejection is a programming error, never retryable — re-throw immediately.
            throw $e;
        } catch (\Throwable $error) {
            // A \PDOException is mapped to a SqlFailure that keeps it, so the retry decision reads its code. A
            // SqlFailure is left as it is.
            $failure = $error;
            if (!($failure instanceof SqlFailure) && $error instanceof \PDOException) {
                $failure = SqlFailure::fromPdo($error);
            }
            // A failure after the body returned is the COMMIT stage (a rollbackOnly tx has none). A
            // connection error there may have reached the server after the COMMIT took effect, so
            // re-running the body could write twice: surface it. A serialization failure / deadlock at
            // COMMIT means the tx was not committed and stays retryable. #330 defect 2.
            $commitConnectionError = $bodyReturned && !$opts->rollbackOnly && isConnectionError($failure);
            if ($attempt < $retryLimit && $opts->retryOnError && !$commitConnectionError && isRetryableTxError($failure)) {
                $checkAttempts = isConnectionError($failure) ? $retryLimit : 0;
                // Exponential backoff before RETRYing the whole transaction on a fresh connection.
                $backoffMs = $opts->retryDurationMs * (2 ** ($attempt - 1));
                if ($backoffMs > 0) {
                    usleep($backoffMs * 1000);
                }
                continue;
            }
            throw $failure;
        }
    }
}

/**
 * The simple form of {@see withTransactionDecided()}: `$body` returns a value ⇒ COMMIT + return it; a
 * thrown exception ⇒ ROLLBACK + re-raise. For a body that never legitimately rolls back with a value.
 *
 * @param callable(ExecutionContext):mixed $body
 */
function withTransaction(ExecutionContext $ctx, callable $body): mixed
{
    return withTransactionDecided($ctx, static fn (ExecutionContext $txCtx): TxDecision => commit($body($txCtx)));
}
