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
 * through the leaf transport ({@see execute()} / {@see run()})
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
 * adapters (this module's {@see PdoDriver} + {@see PdoTxConnection}, which ARE the ONE driver
 * contact) comes up empty in the runtime SQL path — that is the AC.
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
 *
 * @internal
 */
// @implements MW-4
interface Connection
{
    /**
     * Run a SELECT / RETURNING statement; return the raw rows (FETCH_OBJ, byte-identical to the
     * pre-seam path).
     *
     * @param list<mixed> $params
     * @return list<\stdClass>
     */
    // @implements MW-4
    public function execute(string $sql, array $params): array;

    /**
     * Run a non-returning write / DDL statement; return the affected summary.
     *
     * @param list<mixed> $params
     */
    // @implements MW-4
    public function run(string $sql, array $params): RunInfo;

    /**
     * Run a tx-CONTROL statement (BEGIN / COMMIT / ROLLBACK / isolation `SET`) on this connection.
     * Issued via the driver's `exec()` (NOT a prepared statement) — byte-identical to the audited
     * Phase A/B tx-control path (`$pdo->exec('BEGIN')`), which matters on live PG/MySQL where a
     * server-side PREPARE of a transaction-control statement is unreliable. The seam
     * ({@see TxControl}) routes tx-control through the middleware chain to THIS terminal, so a
     * registered middleware OBSERVES the runtime BEGIN/COMMIT/ROLLBACK (Phase D #96, owner option A —
     * 5-language parity with the TS reference that routes them through `run`), while the physical
     * statement stays `exec()` on the SAME owned connection.
     */
    // @implements MW-4
    public function control(string $sql): void;
}

/** The summary of a non-returning write: affected-row count + last insert id (mirrors better-sqlite3). */
// @implements RAW-2
final class RunInfo
{
    /** `$changes` rows were written; `$lastInsertRowid` is the id of the last inserted row. */
    // @implements RAW-2
    public function __construct(
        public readonly int $changes,
        public readonly int|string $lastInsertRowid,
    ) {
    }

    /**
     * The summary of the write `$stmt` just ran on `$pdo`. PostgreSQL has no last insert id: PDO reads it with
     * `lastval()`, which raises for a write that touched no sequence, and the raise aborts the transaction
     * (25P02 on the next statement). It reports 0 there, as the other languages do.
     */
    // @implements RAW-2
    public static function of(\PDO $pdo, \PDOStatement $stmt): self
    {
        $driver = $pdo->getAttribute(\PDO::ATTR_DRIVER_NAME);
        // SQLite counts the last INSERT, UPDATE or DELETE, whatever ran since: another statement wrote no row.
        $wrote = $driver !== 'sqlite' || preg_match('~^(?:\s|--[^\n]*\n|/\*.*?\*/)*(?:INSERT|UPDATE|DELETE|REPLACE|WITH)\b~is', $stmt->queryString) === 1;
        $insertId = match ($driver) {
            'pgsql' => 0,
            'mysql' => self::signed($pdo->lastInsertId()),
            default => (int) $pdo->lastInsertId(),
        };
        return new self($wrote ? $stmt->rowCount() : 0, $insertId);
    }

    /**
     * MySQL's insert id, a signed 64-bit integer, from the unsigned decimal of its 64 bits that PDO gives (`$digits`).
     * `$digits` = high·10^10 + low, and
     * 10^10 = 9765625·2^10: the bits are (high·9765625 + low>>10)<<10 | low&1023, which fits before the shift, and the
     * shift wraps to 64 bits.
     */
    // @implements CRUD-4-1
    private static function signed(string $digits): int
    {
        $high = (int) substr($digits, 0, -10);
        $low = (int) substr($digits, -10);
        return (($high * 9765625 + ($low >> 10)) << 10) | ($low & 1023);
    }
}

/**
 * The per-`\PDO` prepared-statement cache — the ONE place this runtime calls `\PDO::prepare()` (#257).
 *
 * Without it every seam call re-prepared its SQL, so the server re-parsed and re-planned the same
 * statement on every iteration while the PHP *SDK* bench cell cached its `\PDOStatement` by SQL text
 * (`php/orm_bench_sdk/main.php:83-85`) and its own comment claimed to be "matching the native
 * runtime's prepared-statement cache". It was not: this was the same native-vs-SDK asymmetry #138
 * found and fixed in rust/sqlite, left standing in PHP on all three dialects, and it made the
 * published php native÷sdk ratio worse than the runtime actually is.
 *
 * It lives on {@see PdoDriver} — which owns the single `\PDO` and is the sole constructor of both
 * connection classes — because a `\PDOStatement`'s lifetime is its CONNECTION's. {@see
 * PdoDriver::beginTx()} hands out a FRESH {@see PdoTxConnection} per transaction, so a cache held by
 * the tx handle would be thrown away on every tx and cache nothing.
 *
 * Two things this has to get right, both with a finite failure mode:
 *
 *  - **The cursor.** A reused `\PDOStatement` must not be re-executed with rows still pending. `all`
 *    exhausts via `fetchAll`, but `run` reads only `rowCount()` — so a RETURNING write (PG) leaves its
 *    rows unfetched and the NEXT execute of that same statement would fail. {@see run()} closes the
 *    cursor of a statement that has one.
 *  - **The size.** The key is the SQL TEXT, and this runtime expands IN-lists and multi-row VALUES by
 *    COUNT (driver-side, by design), so the set of distinct statements is NOT bounded by the declared
 *    endpoints — a long-lived connection would grow one entry per distinct list length. Past
 *    {@see MAX} entries the map is dropped whole rather than grown (the same 128 bound rust's
 *    `prepare_cached` uses; the hot set is the ~19 declared endpoints, far under it).
 *
 * The key is the SQL as the caller passes it, NOT as `prepare()` receives it: the placeholders (below) are
 * rewritten at prepare time, and that rewrite is deterministic, so caching on the input text hands back the
 * statement built from the identical rewrite.
 *
 * The `\PDO` may be the application's, opened as it is, so:
 *
 *  - **The placeholders.** A PostgreSQL statement arrives with `$1…$N`, the text a middleware sees, and is
 *    prepared with `?` ({@see StaticBundle::positionalPlaceholders()}); each `$N` takes the Nth value.
 *  - **The failures.** A failure is thrown whatever the error mode, and so is a value missing on SQLite. The
 *    attributes of the `\PDO` are read, never set.
 *
 * @internal
 */
// @implements PERF-1-2
final class PreparedStatements
{
    /** The bound on distinct cached statements (rust `prepare_cached` capacity, #138 案A). */
    private const MAX = 128;

    /** @var array<string, \PDOStatement> keyed by the SQL text as handed to {@see rows()} / {@see run()}. */
    private array $stmts = [];

    /** @var array<string, int> of the statements of `*`, by their key: the request each was prepared in. */
    private array $star = [];

    /** @var array<string, array<string, string>> the PostgreSQL array and bytea columns of a statement with a result of these names: name → type. */
    private array $arrays = [];

    /** @var array<string, string> the type of a column of a statement on PostgreSQL that may be of bits, by its text and the column. */
    private array $types = [];

    /** @var array<string, list<int>> on PostgreSQL, the numbers of a statement's `$N`, when not 1, 2, 3 …. */
    private array $numbers = [];

    /** @var array<string, int> on SQLite, how many values each statement takes. */
    private array $wanted = [];

    /** @var array<string, list<string>> on MySQL, the passthrough columns of a statement that are of a binary type. */
    private array $bytes = [];

    /** @var array<string, array<int, array<int, int>>> on MySQL, {@see MysqlWrites::of()} of a statement by the count of its values, as keys. */
    private array $written = [];

    /** Is the statement that runs one the application wrote by hand ({@see rawExecute()})? */
    private bool $byHand = false;

    /** @var array<string, string> on SQLite, {@see StaticBundle::sqliteReals()} of a statement, by it and the places of its floats. */
    private array $reals = [];

    /** The PDO driver name, read at the first statement. */
    private ?string $driver = null;

    /** A transaction may still be open on the `\PDO`, whose ROLLBACK failed: {@see PdoDriver} opens another one. */
    public bool $abandoned = false;

    // @implements PERF-1-2
    public function __construct(private ?\PDO $pdo)
    {
    }

    /** Is the server MySQL? Known once a statement was prepared. */
    // @implements TX-1
    public function isMysql(): bool
    {
        return $this->driver === 'mysql';
    }

    /** The connection the statements are prepared on. It fails once the pools were closed, or the configuration replaced, in a transaction. */
    // @implements MW-4, TX-3, CONF-4
    public function pdo(): \PDO
    {
        return $this->pdo ?? throw new TransactionClosedError();
    }

    /** The name of the PDO driver. */
    // @implements MW-4
    private function driver(): string
    {
        return $this->driver ??= $this->pdo()->getAttribute(\PDO::ATTR_DRIVER_NAME);
    }

    /** Let go of the connection, which closes it: an exception the application keeps holds this in its trace. */
    // @implements TX-4
    public function close(): void
    {
        $this->stmts = $this->star = $this->arrays = $this->types = $this->numbers = $this->wanted = $this->bytes = $this->written = $this->reals = [];
        $this->pdo = null;
    }

    /**
     * Prepare the statement of `$sql` on this connection and cache it, as `$key` when given; or, `$whole`, make one of its own
     * that is sent whole when it runs, and leaves nothing on the server of PostgreSQL.
     */
    // @implements CRUD-4-1, RAW-2-2
    private function prepare(string $sql, ?string $key = null, bool $whole = false): \PDOStatement
    {
        if (count($this->stmts) >= self::MAX) {
            $this->stmts = $this->star = $this->arrays = $this->types = $this->numbers = $this->wanted = $this->bytes = $this->written = $this->reals = [];
        }
        $numbers = null;
        $stmt = $this->driver() === 'pgsql'
            ? $this->pdo()->prepare(StaticBundle::positionalPlaceholders($sql, $numbers), $whole ? [self::wholeStatement() => true] : [])
            : $this->pdo()->prepare($sql);
        if ($stmt === false) {
            throw self::failure($this->pdo);
        }
        if ($numbers !== null) {
            $this->numbers[$sql] = $numbers;
        } elseif ($this->driver === 'sqlite') {
            $this->wanted[$sql] = StaticBundle::sqliteParameterCount($sql);
        }
        if ($whole) {
            return $stmt;
        }
        if (\preg_match('/(?<!\()\*|\btable\b/i', $sql) === 1) { // `TABLE t` is `SELECT * FROM t`
            $this->star[$key ?? $sql] = ConnectionScope::request();
        }
        return $this->stmts[$key ?? $sql] = $stmt;
    }

    /** The option that has PDO send a statement whole. */
    // @implements PERF-1-1
    private static function wholeStatement(): int
    {
        return \PHP_VERSION_ID >= 80400 ? \Pdo\Pgsql::ATTR_DISABLE_PREPARES : \PDO::PGSQL_ATTR_DISABLE_PREPARES;
    }

    /**
     * Execute the statement of `$sql` with `$params`. PDO hands each value over as text, `false` as the empty
     * text and a float short of digits: `false` goes as `0`, as the other drivers bind it, and a float with all
     * its digits ({@see StaticBundle::floatText()}). On MySQL, an integer or a boolean goes as an integer, but for one of a
     * condition of a statement written by hand. On SQLite, where a number is equal to its text in a column of numbers only, and not in an aggregate or a
     * column of a view, every number goes as one.
     *
     * @param list<mixed> $params
     */
    // @implements PERF-1-2, COL-8, COL-8-2
    private function executed(string $sql, array $params): \PDOStatement
    {
        $given = $params;
        // A BIT column of MySQL stores a text as its bytes, and is searched by them in an index. In a condition written by hand,
        // where the column is not known, the value stays a text: every text without a number is equal to the integer 0.
        $sqlite = $this->driver() === 'sqlite';
        $mysql = $this->driver === 'mysql';
        $params = \array_values($params);
        $integers = [];
        $reals = [];
        foreach ($params as $i => $value) {
            if (($sqlite || $mysql) && (\is_int($value) || \is_bool($value))
                && ($sqlite || !$this->byHand || isset(($this->written[$sql][\count($params)] ??= \array_flip(MysqlWrites::of($sql, \count($params))))[$i]))) {
                $integers[$i] = true;
            }
            if ($value === false) {
                $params[$i] = 0;
            } elseif (\is_float($value)) {
                $params[$i] = StaticBundle::floatText($value);
                if ($sqlite && \is_finite($value)) {
                    $reals[] = $i + 1;
                }
            }
        }
        if ($reals !== []) {
            $sql = $this->reals[$sql . "\0" . \implode(',', $reals)] ??= StaticBundle::sqliteReals($sql, $reals);
        }
        // A statement of its own: a native prepare keeps the type a place was first given, and would send a text of
        // digits that comes there later as an integer. The number of values is part of it, for a statement keeps the
        // values bound to it. SQLite has no such type.
        $key = $integers === [] || $sqlite ? $sql : $sql . "\0" . \count($params) . ':' . \implode(',', \array_keys($integers));
        $stmt = $this->stmts[$key] ?? null;
        $kept = $stmt !== null && $this->driver === 'pgsql';
        // The columns of `*`, and of a `TABLE`, follow the table. PostgreSQL refuses a kept statement whose result has other columns
        // since the table changed, and in a transaction the refusal aborts all of it, so there the statement is sent whole. The
        // other PDO drivers keep the names of the first execution while the number of the columns is the same. On MySQL,
        // PDO lets go of them at the end of the results, which sends nothing; on SQLite, which has no such end, the
        // statement is prepared anew in each request.
        $star = $stmt !== null ? $this->star[$key] ?? null : null;
        if ($star !== null && $mysql) {
            try {
                @$stmt->nextRowset();
            } catch (\PDOException) {
                // The last failure on the connection, once more: that of a statement which was told of it.
            }
        } elseif ($stmt === null || ($star !== null && ($kept ? $this->pdo->inTransaction() : $star !== ConnectionScope::request()))) {
            [$stmt, $kept] = [$this->prepare($sql, $key, $kept), false];
        }
        if ($this->numbers !== [] && isset($this->numbers[$sql])) {
            $params = self::numbered($params, $this->numbers[$sql]);
        } elseif ($this->wanted !== [] && \count($params) < $this->wanted[$sql]) {
            throw self::failed('HY093', null, 'the statement takes ' . $this->wanted[$sql] . ' values, got ' . \count($params));
        }
        try {
            $taken = true;
            if ($integers !== []) {
                // Bound here, and not by a function given the statement: the trace of its failure would hold the connection.
                foreach ($params as $i => $value) {
                    // A value the statement does not take fails here, where the `\PDO` does not throw.
                    $taken = $taken && $stmt->bindValue($i + 1, $value, isset($integers[$i]) ? \PDO::PARAM_INT : \PDO::PARAM_STR);
                }
            }
            if (!$taken || !$stmt->execute($integers === [] ? $params : null)) {
                throw self::failure($stmt);
            }
        } catch (\PDOException $e) {
            $this->reset($key, $stmt);
            // `0A000`, or a failure of the statement itself, class `42`: of a kept one it may come of a change to the table.
            // A read runs once more. A write may have saved a part of what it did (a `CALL`).
            if ($kept && ($e->errorInfo[0] === '0A000' || \str_starts_with((string) $e->errorInfo[0], '42'))) {
                unset($this->stmts[$key]);
                if (isReadOnlyStatement($sql) && !$this->pdo->inTransaction()) {
                    return $this->executed($sql, $given);
                }
            }
            throw $e;
        }
        return $stmt;
    }

    /**
     * Leave the statement of `$sql`, which failed, able to run again: reset it, or else drop it, to be prepared anew.
     * PDO SQLite does not reset a statement on every failure, and one left as it is takes no more values.
     */
    // @implements SQL-4
    private function reset(string $sql, \PDOStatement $stmt): void
    {
        try {
            $reset = $stmt->closeCursor();
        } catch (\PDOException) {
            $reset = false; // the failure of the statement is the one to report
        }
        if (!$reset) {
            unset($this->stmts[$sql]);
        }
    }

    /**
     * The values in the order of a statement's `?`s: the Nth for each `$N`. The numbers are 1 to the count of the
     * values.
     *
     * @param list<mixed> $params
     * @param list<int> $numbers
     * @return list<mixed>
     */
    // @implements SQL-1-2
    private static function numbered(array $params, array $numbers): array
    {
        $named = array_unique($numbers);
        $count = count($params);
        if (count($named) !== $count || min($named) !== 1 || max($named) !== $count) {
            throw self::failed('HY093', null, "the statement does not name each of its {$count} values \$1 to \${$count}");
        }
        return array_map(static fn (int $n): mixed => $params[$n - 1], $numbers);
    }

    /**
     * Run a tx-control statement with `exec()`.
     */
    // @implements PERF-1-2
    public function control(string $sql): void
    {
        if ($this->pdo()->exec($sql) === false) {
            throw self::failure($this->pdo);
        }
    }

    /** The failure `$failed` holds and did not throw: that of a connection whose error mode only answers `false`. */
    // @implements CONF-13
    private static function failure(\PDO|\PDOStatement $failed): \PDOException
    {
        return self::failed(...$failed->errorInfo());
    }

    // @implements CONF-13
    private static function failed(string $state, int|string|null $code, ?string $message): \PDOException
    {
        $e = new \PDOException("SQLSTATE[{$state}]: {$code} {$message}");
        $e->errorInfo = [$state, $code, $message];
        return $e;
    }

    /**
     * Run a statement whose rows are not read.
     *
     * @param list<mixed> $params
     * @param bool|null $byHand the application wrote it; null for a part of the statement that runs, which is as that is
     */
    // @implements PERF-1-2
    public function run(string $sql, array $params, ?bool $byHand = null): RunInfo
    {
        $this->byHand = $byHand ?? $this->byHand;
        $stmt = $this->executed($sql, $params);
        $info = RunInfo::of($this->pdo, $stmt);
        if ($stmt->columnCount() > 0) {
            $stmt->closeCursor(); // the rows of a RETURNING write: left unread, they fail the next execute
        }
        return $info;
    }

    /**
     * Run a SELECT / RETURNING statement and read its rows, as `$spec` says ({@see ReadSpec}): on MySQL, a write given
     * its `returning` plan yields the primary keys of the rows it wrote ({@see MysqlReturning}), and the bytes in the
     * `binary` columns are read as their base64 text ({@see binaryRead()}). Without either, a `DELETE … RETURNING` of
     * the application on MySQL yields the rows it deleted, and any other statement is read as it is written
     * ({@see read()}), its rows as lists of cells where `$spec` takes them ({@see cells()}).
     *
     * @param list<mixed> $params
     * @return list<\stdClass>|list<list<mixed>>
     */
    // @implements GEN-12
    public function rows(string $sql, array $params, ?ReadSpec $spec = null): array
    {
        $this->byHand = $spec !== null && $spec->byHand;
        if ($spec !== null && $spec->returning !== null) {
            return MysqlReturning::rows($this, $sql, $params, $spec->returning, $spec->binary);
        }
        if ($spec !== null && $spec->binary !== []) {
            return $this->binaryRead($sql, $params, $spec->binary, $spec->fields);
        }
        if ($this->driver() === 'mysql') {
            $deleted = MysqlReturning::deleted($this, $sql, $params);
            if ($deleted !== null) {
                return $deleted;
            }
        }
        return $spec?->cells === null ? $this->read($sql, $params, $spec?->fields) : $this->cells($sql, $params, $spec->cells, $spec->fields);
    }

    /**
     * Run a statement as it is written and read its rows. PDO hands a PostgreSQL array over as its text: it reads as
     * a list here.
     *
     * @param list<mixed> $params
     * @return list<\stdClass>
     */
    // @implements GEN-12, SQL-3
    public function read(string $sql, array $params, ?array $fields = null): array
    {
        $stmt = $this->executed($sql, $params);
        return $this->objects($sql, $stmt, $stmt->fetchAll(\PDO::FETCH_OBJ), $fields);
    }

    /**
     * {@see read()} with each row as the list of its cells, and `$cells->names` the column of each. The names are those
     * of the first row: PDO sends a query of its own to describe a column. A result with two columns of one name is read
     * as {@see read()} does, and leaves `$cells->names` null.
     *
     * @param list<mixed> $params
     * @return list<list<mixed>>|list<\stdClass>
     */
    private function cells(string $sql, array $params, Cells $cells, ?array $fields): array
    {
        $stmt = $this->executed($sql, $params);
        $first = $stmt->fetch(\PDO::FETCH_OBJ);
        if ($first === false) {
            return $this->objects($sql, $stmt, [], null);
        }
        $names = array_keys(get_object_vars($first));
        if (count($names) !== $stmt->columnCount()) {
            return $this->objects($sql, $stmt, [$first, ...$stmt->fetchAll(\PDO::FETCH_OBJ)], $fields);
        }
        $rows = $stmt->fetchAll(\PDO::FETCH_NUM);
        $this->assertWhole($stmt);
        array_unshift($rows, array_values(get_object_vars($first)));
        if ($this->driver === 'pgsql') {
            $at = array_flip($names);
            foreach ($this->arrays[$sql . "\0" . implode("\0", $names)] ??= $this->arrayColumns($stmt, $names, static fn (int|string $name): array => array_column($rows, $at[$name])) as $name => $type) {
                $i = $at[$name];
                foreach ($rows as &$row) {
                    if ($row[$i] !== null) {
                        $row[$i] = self::pgValue($row[$i], $type, (string) $name);
                    }
                }
                unset($row);
            }
            foreach ($this->bits($sql, $stmt, $names, $fields, $rows, static fn (array $row, string $name): mixed => $row[$at[$name]]) as $name => $kind) {
                foreach ($rows as &$row) {
                    $row[$at[$name]] = self::bitsNumber($row[$at[$name]], $kind, $fields['model'], $name);
                }
                unset($row);
            }
        }
        $cells->names = $names;
        return $rows;
    }

    /**
     * The rows of a statement that ran, with each PostgreSQL array as a list and each bytea as its base64 text.
     *
     * @param list<\stdClass> $rows
     * @return list<\stdClass>
     */
    private function objects(string $sql, \PDOStatement $stmt, array $rows, ?array $fields): array
    {
        $this->assertWhole($stmt);
        if ($rows !== [] && $this->driver === 'pgsql') {
            $names = array_keys(get_object_vars($rows[0]));
            foreach ($this->arrays[$sql . "\0" . implode("\0", $names)] ??= $this->arrayColumns($stmt, $names, static fn (int|string $name): array => array_column($rows, $name)) as $name => $type) {
                foreach ($rows as $row) {
                    if ($row->$name !== null) {
                        $row->$name = self::pgValue($row->$name, $type, $name);
                    }
                }
            }
            foreach ($this->bits($sql, $stmt, $names, $fields, $rows, static fn (\stdClass $row, string $name): mixed => $row->$name) as $name => $kind) {
                foreach ($rows as $row) {
                    $row->$name = self::bitsNumber($row->$name, $kind, $fields['model'], $name);
                }
            }
        }
        return $rows;
    }

    /**
     * The columns of bits that `$fields` declares a number, a boolean or a list of them, each with the declared kind (`list`: the bits
     * are no number). A column's type is asked for only when its first value may be the digits of bits: PDO gives a number of
     * PostgreSQL as one, and a decimal as its digits.
     *
     * @param list<int|string> $names
     * @param array{model: string, columns: list<array{0: string, 1: mixed}>}|null $fields
     * @param list<mixed> $rows
     * @param callable(mixed, string): mixed $cell the value a row has of a column
     * @return array<string, string>
     */
    // @implements COL-8
    private function bits(string $sql, \PDOStatement $stmt, array $names, ?array $fields, array $rows, callable $cell): array
    {
        $bits = [];
        foreach ($fields['columns'] ?? [] as [$name, $kind]) {
            $kind = $kind['nullable'] ?? $kind;
            $element = is_array($kind) ? ($kind['list'] ?? null) : null;
            $element = is_array($element) ? ($element['nullable'] ?? null) : $element;
            if (in_array($element, ['int', 'float', 'bool'], true)) {
                if (in_array($this->arrays[$sql . "\0" . implode("\0", $names)][$name] ?? '', ['_bit', '_varbit'], true)) {
                    $bits[$name] = 'list';
                }
            } elseif (($kind === 'int' || $kind === 'bool') && in_array($name, $names, true)) {
                $value = null;
                foreach ($rows as $row) {
                    if (($value = $cell($row, $name)) !== null) {
                        break;
                    }
                }
                if (is_string($value) && strspn($value, '01') === strlen($value)) {
                    $type = $this->types["{$sql}\0{$name}"] ??= $this->columnType($stmt, $names, $name);
                    if ($type === 'bit' || $type === 'varbit') {
                        $bits[$name] = $type === 'bit' ? $kind : 'list';
                    }
                }
            }
        }
        return $bits;
    }

    /** @param list<int|string> $names */
    private function columnType(\PDOStatement $stmt, array $names, string $name): string
    {
        for ($i = $stmt->columnCount() - 1; $i >= 0; $i--) { // of two columns of one name, a row has the later one
            if (count($names) === $stmt->columnCount() ? $names[$i] === $name : ($stmt->getColumnMeta($i)['name'] ?? '') === $name) {
                return (string) ($stmt->getColumnMeta($i)['native_type'] ?? '');
            }
        }
        return '';
    }

    /** The number, or the boolean, of a cell of `BIT`; a `list` is of bits that are no number. */
    // @implements COL-8, COL-8-1
    private static function bitsNumber(mixed $digits, string $kind, string $model, string $name): mixed
    {
        if ($digits === null) {
            return null;
        }
        $n = $kind === 'list' ? null : bindec($digits);
        if (!is_int($n)) {
            throw new \UnexpectedValueException("{$model}: {$name}: " . ($kind === 'list' ? 'bits of this type are no number' : 'a BIT value is outside the int range (an i64)'));
        }
        return $kind === 'bool' && $n <= 1 ? $n === 1 : $n;
    }

    /** A SQLite statement that fails part-way through its rows ends them there. */
    private function assertWhole(\PDOStatement $stmt): void
    {
        if ($this->driver === 'sqlite' && $stmt->errorCode() !== '00000') {
            throw self::failure($stmt);
        }
    }

    /** A cell of a column of `$type`, an array or a bytea; PDO hands a bytea over as a stream. */
    // @implements GEN-12-2
    private static function pgValue(mixed $value, string $type, string $name): mixed
    {
        return $type === 'bytea'
            ? base64_encode(is_resource($value) ? (string) stream_get_contents($value) : $value)
            : StaticBundle::pgArrayValue($value, substr($type, 1), $name);
    }

    /**
     * The array and bytea columns of a statement's rows. A column's type is asked for only when its first value looks
     * like an array, or it has none: PDO sends a query of its own to describe a column.
     *
     * @param list<int|string> $names
     * @param callable(int|string): list<mixed> $valuesOf the values of a column
     * @return array<string, string>
     */
    // @implements GEN-12
    private function arrayColumns(\PDOStatement $stmt, array $names, callable $valuesOf): array
    {
        $arrays = [];
        $at = null;
        foreach ($names as $i => $name) {
            $value = null;
            foreach ($valuesOf($name) as $value) {
                if ($value !== null) {
                    break;
                }
            }
            if (is_resource($value)) {
                $arrays[$name] = 'bytea';
            } elseif ($value === null || (is_string($value) && str_starts_with($value, '{'))) {
                if (count($names) !== $stmt->columnCount()) { // of two columns of one name, a row has the later one
                    $at ??= array_flip(array_map(static fn (int $c): string => (string) ($stmt->getColumnMeta($c)['name'] ?? ''), range(0, $stmt->columnCount() - 1)));
                    $i = $at[$name];
                }
                $type = (string) ($stmt->getColumnMeta($i)['native_type'] ?? '');
                if (str_starts_with($type, '_') || $type === 'bytea') {
                    $arrays[$name] = $type;
                }
            }
        }
        return $arrays;
    }

    /**
     * Run a statement whose `$columns` are passthrough columns and read its rows, a cell of bytes in those columns as
     * its base64 text. {@see read()} gives a PostgreSQL bytea as that already. PDO does not say whether a
     * column of MySQL holds bytes or text: the server is asked, once for the statement. SQLite tells it for the row in hand.
     *
     * @param list<mixed> $params
     * @param list<string> $columns
     * @return list<\stdClass>
     */
    // @implements GEN-12
    public function binaryRead(string $sql, array $params, array $columns, ?array $fields = null): array
    {
        if ($this->driver() === 'sqlite') {
            return $this->sqliteBinaryRead($sql, $params, $columns);
        }
        $stmt = $this->executed($sql, $params);
        $rows = $this->objects($sql, $stmt, $stmt->fetchAll(\PDO::FETCH_OBJ), $fields);
        if ($rows === [] || $this->driver !== 'mysql') {
            return $rows;
        }
        foreach ($this->bytes[$sql] ??= $this->mysqlBytes($sql, $stmt, $params, $columns) as $name) {
            foreach ($rows as $row) {
                $v = $row->$name ?? null;
                if (is_string($v)) {
                    $row->$name = base64_encode($v);
                }
            }
        }
        return $rows;
    }

    /** What a MySQL statement holds that stands only in one of its own: comments, the `;` and three words. $1: a quoted text or name, which stays. */
    private const OF_ITS_OWN = '/(`(?:[^`]++|``)*+`|\'(?:[^\'\\\\]++|\\\\.|\'\')*+\'|"(?:[^"\\\\]++|\\\\.|"")*+")|\/\*(?!!).*?\*\/|(?:--(?=\s|$)|#)[^\n]*+|;|\b(?:SQL_CALC_FOUND_ROWS|SQL_BUFFER_RESULT|HIGH_PRIORITY)\b/is';

    /**
     * Of `$columns` of the result of `$sql` on MySQL, which `$ran`, the ones that hold bytes: of the character set `binary`, as a number is
     * too. The server says it of the statement itself, whatever its columns come from, and reads no row for it.
     *
     * @param list<mixed> $params
     * @param list<string> $columns
     * @return list<string>
     */
    // @implements GEN-12
    private function mysqlBytes(string $sql, \PDOStatement $ran, array $params, array $columns): array
    {
        $at = [];
        $names = [];
        for ($i = 0, $n = $ran->columnCount(); $i < $n; $i++) {
            $names[] = "c{$i}";
            $meta = $ran->getColumnMeta($i);
            if ($meta !== false && in_array($meta['name'], $columns, true)) { // of two columns of one name, a row has the later one
                $at[$meta['name']] = str_ends_with($meta['native_type'] ?? '', 'BLOB') || str_ends_with($meta['native_type'] ?? '', 'STRING') ? $i : null;
            }
        }
        $at = array_filter($at, is_int(...));
        if ($at === []) {
            return [];
        }
        $asked = implode(', ', array_map(static fn (int $i): string => "CHARSET(MAX(c{$i}))", $at));
        $sql = (string) preg_replace(self::OF_ITS_OWN, '$1 ', $sql);
        if (preg_match('/^[\s(]*(?:select|with|table|values|call)\b/i', $sql) !== 1) { // SHOW, EXPLAIN: they give text
            return [];
        }
        $stmt = $this->pdo->prepare('WITH asked (' . implode(', ', $names) . ") AS ({$sql}) SELECT {$asked} FROM asked WHERE FALSE");
        if ($stmt === false || !$stmt->execute($params)) {
            throw self::failure($stmt === false ? $this->pdo : $stmt);
        }
        return array_keys(array_combine(array_keys($at), $stmt->fetch(\PDO::FETCH_NUM)), 'binary', true);
    }

    /**
     * {@see binaryRead()} on SQLite, which tells whether a cell is a BLOB for the row it has just read.
     *
     * @param list<mixed> $params
     * @param list<string> $columns
     * @return list<\stdClass>
     */
    // @implements GEN-12
    private function sqliteBinaryRead(string $sql, array $params, array $columns): array
    {
        $stmt = $this->executed($sql, $params);
        $at = null;
        $rows = [];
        while (($row = $stmt->fetch(\PDO::FETCH_OBJ)) !== false) {
            $at ??= array_filter(array_map(static fn (int $i): string => (string) ($stmt->getColumnMeta($i)['name'] ?? ''), range(0, $stmt->columnCount() - 1)), static fn (string $name): bool => in_array($name, $columns, true));
            foreach ($at as $i => $name) {
                if ($row->$name !== null && in_array('blob', $stmt->getColumnMeta($i)['flags'] ?? [], true)) {
                    $row->$name = base64_encode($row->$name);
                }
            }
            $rows[] = $row;
        }
        // A SQLite statement that fails part-way through its rows ends them there.
        if ($stmt->errorCode() !== '00000') {
            throw self::failure($stmt);
        }
        return $rows;
    }
}

/**
 * A {@see Connection} view over a tx's OWNED {@see PdoTxConnection} handle. The seam resolves this
 * (via `connectionFor`) for every statement inside a tx of the tx's own database — an unnamed one, or one naming that
 * database — so all of THOSE run on the SAME owned connection (a statement naming a DIFFERENT database is rejected instead). It funnels `execute`/`run` to the handle's PDO — the SAME single `\PDO` the tx issued
 * its `BEGIN` on — so a statement mis-routed to a DIFFERENT (autocommit) connection would escape the
 * transaction (the mutation the atomicity "teeth" test exploits).
 *
 * @internal
 */
// @implements TX-13
final class TxConnectionAdapter implements Connection
{
    /** The failure of a statement of the transaction, if one failed. */
    private ?\PDOException $failure = null;
    /** The database rolled the transaction back with that failure: a further statement would commit by itself. */
    private bool $rolledBack = false;
    /** The last failure, until {@see rolledBack()} has asked what it did: never asked for one that leaves the body. */
    private ?\PDOException $unasked = null;
    /** The transaction has ended: a statement sent now would run outside it. */
    private bool $ended = false;
    /** The body ended the transaction with a COMMIT or a ROLLBACK of its own. */
    public bool $endedByOwn = false;
    /** What the body wrote was saved before its end: it is not run again. */
    public bool $saved = false;
    /** PostgreSQL answers the COMMIT of the body that is sent now with a ROLLBACK and no error. */
    private bool $losing = false;
    /** It did so. */
    public bool $lost = false;

    // @implements MW-4
    public function __construct(private readonly PdoTxConnection $tx)
    {
    }

    // @implements TX-13
    public function execute(string $sql, array $params, ?ReadSpec $spec = null): array
    {
        $this->assertMayRun($sql);
        try {
            return $this->tx->all($sql, $params, $spec);
        } catch (\PDOException $e) {
            $this->failed($e);
            throw $e;
        }
    }

    // @implements TX-13
    public function run(string $sql, array $params, bool $byHand = false): RunInfo
    {
        $this->assertMayRun($sql);
        try {
            return $this->tx->run($sql, $params, $byHand);
        } catch (\PDOException $e) {
            $this->failed($e);
            throw $e;
        }
    }

    /** The statements of transaction control an application may write by hand. */
    private const CONTROL = '/^\s*(?:(commit|end)|(rollback|abort)|begin|start\s+transaction)\b(?!.*\bto\b)/is';

    /** A comment: what is asked of a statement is its first words. */
    private const COMMENT = '~--.*|#.*|/\*(?s:.*?)\*/~';

    /**
     * The body ran `$sql`, written by hand: does it end the transaction, begin another one, or save what was written before?
     * MySQL saves that before it runs some statements, so also of one that `$failed`.
     */
    // @implements TX-1, TX-9, TX-10-4
    public function ranByHand(string $sql, bool $failed): void
    {
        $sql = (string) preg_replace(self::COMMENT, ' ', $sql);
        if (!$failed && preg_match(self::CONTROL, $sql, $control, PREG_UNMATCHED_AS_NULL) === 1) {
            // `COMMIT AND CHAIN` begins the next transaction
            $this->endedByOwn = ($control[1] ?? $control[2]) !== null && preg_match('/\band\s+chain\b/i', $sql) !== 1;
            if ($control[1] !== null) {
                $this->lost = $this->lost || $this->losing;
                $this->saved = $this->saved || !$this->losing;
            }
        }
        // MySQL commits before these by itself
        if (preg_match('/^\s*(?:create|alter|drop|truncate|rename|grant|revoke|lock|begin|start|analyze|optimize|repair|check|flush|reset|cache|install|uninstall)\b(?!\s+temporary\b)/i', $sql) === 1 && $this->tx->isMysql()) {
            $this->saved = true;
        }
    }

    /** End the adapter with its transaction: every later statement fails. */
    // @implements TX-3
    public function end(): void
    {
        $this->ended = true;
    }

    /** The failure of a statement of the transaction, or null when none failed. */
    // @implements TX-13
    public function failure(): ?\PDOException
    {
        return $this->failure;
    }

    // @implements TX-13
    public function rolledBack(): bool
    {
        if ($this->unasked !== null) {
            [$error, $this->unasked] = [$this->unasked, null];
            $this->rolledBack = $this->tx->rolledBackBy($error);
        }
        return $this->rolledBack;
    }

    /** After a failure: will the database answer COMMIT with a rollback (PostgreSQL)? */
    // @implements TX-13
    public function aborted(): bool
    {
        return $this->tx->aborted();
    }

    // @implements TX-13
    private function assertMayRun(string $sql): void
    {
        if ($this->ended) {
            throw new TransactionClosedError();
        }
        if ($this->endedByOwn && !isReadOnlyStatement($sql = (string) preg_replace(self::COMMENT, ' ', $sql)) && preg_match(self::CONTROL, $sql) !== 1) {
            preg_match('/\w*/', ltrim($sql), $word);
            throw new WriteOutsideTransactionError(strtoupper($word[0]), null, true);
        }
        if ($this->rolledBack()) {
            throw new TransactionRolledBackError($this->failure);
        }
        if ($this->failure !== null) {
            $commits = preg_match(self::CONTROL, (string) preg_replace(self::COMMENT, ' ', $sql), $control) === 1 && ($control[1] ?? '') !== '';
            $this->losing = $commits && $this->aborted();
        }
    }

    // @implements TX-13
    private function failed(\PDOException $e): void
    {
        // PostgreSQL answers every statement after the failed one with 25P02: the first is the cause.
        if ($this->failure === null || pdoErrorCodes($e)['sqlstate'] !== '25P02') {
            $this->failure = $e;
        }
        $this->unasked = $e;
    }

    // @implements MW-4
    public function control(string $sql): void
    {
        // The runtime BEGIN/COMMIT/ROLLBACK/isolation-SET on the SAME owned tx connection (Phase D #96).
        $this->tx->control($sql);
    }
}

// ── The SQL driver seam (§5) — prepare + beginTx over a \PDO ───────────────────

/**
 * The minimal SQL-driver seam the runtime needs: a {@see Connection} for the non-tx path plus a
 * {@see PdoDriver::beginTx()} that acquires an OWNED tx handle. This is the PHP analogue of the
 * Python `Driver` (prepare + begin_tx) / go's `*sql.DB` (Query/Exec + Begin). A single `\PDO`
 * backs it (PHP has no pool); the tx therefore owns THAT `\PDO` for its span.
 *
 * It is itself the {@see Connection} of the non-tx path: whoever holds it runs on the `\PDO` it has at that moment, and
 * nothing else keeps one it has replaced.
 *
 * @internal
 */
// @implements TX-11, TX-4, MW-4
final class PdoDriver implements Connection
{
    private \PDO $pdo;
    /**
     * ONE prepared-statement cache per `\PDO` (#257) — shared by the non-tx statements and
     * every {@see beginTx()} handle, because they all issue their SQL on this ONE connection and a
     * `\PDOStatement` belongs to the connection that prepared it.
     */
    private ?PreparedStatements $stmts = null;
    /** The handle of the latest {@see beginTx()}, for {@see lastTxUnusable()}. */
    private ?PdoTxConnection $lastTx = null;

    /**
     * @param ?\PDO $pdo the connection; null: `$connect` opens it at the first use.
     * @param (\Closure(): \PDO)|null $connect opens a new `\PDO` from this driver's own connection parameters
     *        — given by {@see PdoPoolFactory::build()}, which built `$pdo` from them. {@see beginTx()} uses it
     *        to replace a connection that failed the probe of a retry after a connection error. `null` for
     *        a driver over a caller's `\PDO` ({@see Context::forPdo()}), whose parameters it does not have.
     */
    // @implements TX-11
    public function __construct(?\PDO $pdo, private readonly ?\Closure $connect = null)
    {
        if ($pdo !== null) {
            $this->use($pdo);
        }
    }

    /** Make `$pdo` this driver's connection, with its own prepared-statement cache. */
    // @implements TX-11
    private function use(\PDO $pdo): void
    {
        $this->pdo = $pdo;
        $this->stmts = new PreparedStatements($pdo);
    }

    /** The statements of the connection, which is opened now if none was yet. */
    // @implements TX-11
    private function stmts(): PreparedStatements
    {
        if ($this->stmts === null) {
            $this->use(($this->connect)());
        }
        return $this->stmts;
    }

    /** Open another `\PDO` in the place of one that is {@see PreparedStatements::$abandoned}. A caller's `\PDO` stays. */
    // @implements TX-4
    private function replaceAbandoned(): void
    {
        if ($this->stmts()->abandoned && $this->connect !== null) {
            $this->stmts->close();
            $this->use(($this->connect)());
        }
    }

    /** Close the connection, whoever still holds this driver; a caller's `\PDO` is let go of. A further statement opens another one. */
    // @implements CONF-4
    public function close(): void
    {
        $this->abandon();
        $this->stmts?->close();
        unset($this->pdo);
    }

    /** Is a connection open that is not to be replaced? */
    // @implements TX-16
    public function isOpen(): bool
    {
        return $this->stmts !== null && !$this->stmts->abandoned;
    }

    /** A request ended: a transaction the application began and left open is rolled back. A caller's `\PDO` stays as it is. */
    // @implements TX-10-3
    public function endLeftOpen(): void
    {
        if ($this->connect === null || $this->stmts === null || $this->stmts->abandoned) {
            return;
        }
        // Before PHP 8.4, PDO does not tell of a transaction of SQLite that a statement began: the ROLLBACK does.
        $told = \PHP_VERSION_ID >= 80400 || $this->pdo->getAttribute(\PDO::ATTR_DRIVER_NAME) !== 'sqlite';
        if ($told && !$this->pdo->inTransaction()) {
            return;
        }
        try {
            $this->pdo->exec('ROLLBACK');
        } catch (\PDOException $e) {
            if (!str_contains($e->getMessage(), 'no transaction is active')) {
                $this->abandon();
            }
        }
    }

    /** The connection broke: the next statement opens another one. */
    // @implements TX-8
    public function abandon(): void
    {
        if ($this->stmts !== null) {
            $this->stmts->abandoned = true;
        }
    }

    /** The raw PDO (so callers that must reach the driver — LiveDb resets — still can). */
    // @implements MW-4
    public function pdo(): \PDO
    {
        $this->replaceAbandoned();
        return $this->pdo;
    }

    /** The non-tx {@see Connection} adapter (the ONE driver contact for reads / non-tx writes). */
    // @implements MW-4
    public function connection(): Connection
    {
        return $this;
    }

    // @implements MW-4
    public function execute(string $sql, array $params, ?ReadSpec $spec = null): array
    {
        $this->replaceAbandoned();
        return $this->stmts->rows($sql, $params, $spec);
    }

    // @implements MW-4
    public function run(string $sql, array $params, bool $byHand = false): RunInfo
    {
        $this->replaceAbandoned();
        return $this->stmts->run($sql, $params, $byHand);
    }

    // @implements MW-4
    public function control(string $sql): void
    {
        $this->replaceAbandoned();
        // exec() (NOT prepare) — byte-identical to the Phase A `$pdo->exec('BEGIN'/'COMMIT'/...)`.
        $this->stmts->control($sql);
    }

    /** Did the BEGIN (with its isolation SET) or a ROLLBACK of the latest transaction opened on this driver fail? */
    // @implements TX-4
    public function lastTxUnusable(): bool
    {
        return $this->lastTx?->unusable() ?? false;
    }

    /**
     * Acquire an OWNED {@see PdoTxConnection} for a transaction (per-execution connection ownership,
     * §3). It ONLY hands out the owned connection handle — it does NOT issue any SQL.
     *
     * **Phase D #96 (owner option A):** the isolation prelude + `BEGIN` are NO LONGER issued here.
     * The seam combinator ({@see withTransactionDecided()}) pins the returned handle FIRST, then
     * issues the prelude + `BEGIN` THROUGH the seam ({@see TxControl}) on the pinned connection —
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
     *
     * `$given`: the connection was given to the transaction ({@see TransactionOptions::$connection}), and none takes its place.
     */
    // @implements TX-11
    public function beginTx(int $checkAttempts = 0, bool $given = false): PdoTxConnection
    {
        if (!$given) {
            $this->replaceAbandoned();
        }
        for ($attempt = 1; ; $attempt++) {
            $tx = new PdoTxConnection($this->stmts());
            $this->lastTx = $tx;
            if ($checkAttempts === 0) {
                return $tx;
            }
            try {
                $tx->all('SELECT 1', []);
                return $tx;
            } catch (\Throwable $e) {
                $tx->release(true);
                if ($attempt >= $checkAttempts) {
                    throw $e;
                }
                if ($this->connect !== null) {
                    // Dropping the last reference to the dead \PDO closes it.
                    $this->use(($this->connect)());
                }
            }
        }
    }
}

/**
 * The OWNED tx handle over a `\PDO` (Phase A / #79) — the PHP analogue of v1 `PoolTransaction` /
 * go's `*sql.Tx` / python's `_SqliteTxConnection`. It holds ONE connection (PHP's single `\PDO`) for
 * the transaction's whole duration: every statement in the tx body of the tx's own database runs on it (`all` / `run`)
 * — a statement naming a DIFFERENT database is rejected — the
 * tx ends by running {@see commit()} / {@see rollback()} on the SAME owned connection, and the
 * combinator then {@see release()}s it EXACTLY ONCE.
 *
 * **Release ownership**: `commit`/`rollback` ONLY run the SQL — they do NOT release. The seam
 * combinator ({@see withTransactionDecided()}) is the SOLE owner of {@see release()}, calling it in a
 * `finally` so the owned connection is reset on EVERY path (success, body error, AND a
 * commit/rollback that itself throws — the leak the #78 self-release model missed). {@see release()}
 * is idempotent (a second call is a no-op).
 *
 * @internal
 */
// @implements TX-4, TX-13
final class PdoTxConnection
{
    private bool $released = false;
    /** How many times {@see release()} actually ran its body (must be EXACTLY 1 over a tx lifetime). */
    private int $releaseCount = 0;
    /** The `destroy` flag of the effective release (null until released) — true ⇒ the poisoned path. */
    private ?bool $releasedDestroy = null;
    /** Set once a tx-control statement ran: until then nothing of this transaction is open. */
    private bool $begun = false;
    /** Set when the BEGIN (with its isolation SET) or a ROLLBACK of this transaction threw. */
    private bool $unusable = false;

    // @implements TX-15
    public function __construct(private readonly PreparedStatements $stmts)
    {
    }

    // @implements TX-1
    public function isMysql(): bool
    {
        return $this->stmts->isMysql();
    }

    // @implements TX-4
    public function markUnusable(): void
    {
        $this->unusable = true;
    }

    // @implements TX-4
    public function unusable(): bool
    {
        return $this->unusable;
    }

    /** The number of effective releases (the leak-guard assertion: EXACTLY 1 on every tx path). */
    // @implements TX-15
    public function releaseCount(): int
    {
        return $this->releaseCount;
    }

    /** The `destroy` flag of the effective release (true ⇒ poisoned/destroyed; null ⇒ not released). */
    // @implements TX-15
    public function releasedDestroy(): ?bool
    {
        return $this->releasedDestroy;
    }

    /**
     * @param list<mixed> $params
     * @return list<\stdClass>
     */
    // @implements MW-4
    public function all(string $sql, array $params, ?ReadSpec $spec = null): array
    {
        return $this->stmts->rows($sql, $params, $spec);
    }

    /**
     * @param list<mixed> $params
     */
    // @implements MW-4
    public function run(string $sql, array $params, bool $byHand = false): RunInfo
    {
        return $this->stmts->run($sql, $params, $byHand);
    }

    /**
     * Run a tx-CONTROL statement (BEGIN / COMMIT / ROLLBACK / isolation `SET`) on the OWNED connection
     * via `exec()` (NOT a prepared statement) — byte-identical to the audited Phase A/B tx-control
     * path. This is the terminal the seam ({@see TxControl}) reaches for a runtime tx-control
     * statement, so a registered middleware observes it while the physical statement stays `exec()` on
     * the SAME owned connection. A failure propagates so the combinator releases with `destroy=true`
     * (a COMMIT/ROLLBACK that raised leaves the connection in an unknown state — it must not be reused).
     */
    // @implements MW-4
    public function control(string $sql): void
    {
        $this->stmts->control($sql);
        $this->begun = true;
    }

    /**
     * After a statement of the transaction failed with `$error`: did the database end the transaction with it, so that
     * the connection commits every further statement by itself? MySQL does on a deadlock, and on a lock wait timeout
     * where the server is set to; SQLite on ON CONFLICT ROLLBACK, RAISE(ROLLBACK) and some I/O failures. PostgreSQL does
     * not (see {@see aborted()}).
     */
    // @implements TX-13
    public function rolledBackBy(\PDOException $error): bool
    {
        $errno = pdoErrorCodes($error)['errno'];
        return match ($this->stmts->pdo()->getAttribute(\PDO::ATTR_DRIVER_NAME)) {
            'mysql' => $errno === 1213 || ($errno === 1205 && $this->rollsBackOnTimeout()),
            'sqlite' => $this->sqliteTransactionEnded(),
            default => false,
        };
    }

    // @implements TX-13
    private function rollsBackOnTimeout(): bool
    {
        try {
            return (int) $this->stmts->pdo()->query('SELECT @@innodb_rollback_on_timeout')->fetchColumn() === 1;
        } catch (\Throwable) {
            return false; // the connection is gone: it runs nothing more
        }
    }

    /** Asked with a BEGIN, which SQLite refuses inside a transaction: PDO does not know of one that exec() opened. */
    // @implements TX-13
    private function sqliteTransactionEnded(): bool
    {
        try {
            if (@$this->stmts->pdo()->exec('BEGIN') === false) {
                return false;
            }
        } catch (\PDOException) {
            return false;
        }
        $this->stmts->pdo()->exec('ROLLBACK');
        return true;
    }

    /** After a failure: is the PostgreSQL transaction one that can only be rolled back? It answers no statement then. */
    // @implements TX-13
    public function aborted(): bool
    {
        if ($this->stmts->pdo()->getAttribute(\PDO::ATTR_DRIVER_NAME) !== 'pgsql') {
            return false;
        }
        try {
            if (@$this->stmts->pdo()->query('SELECT 1') !== false) {
                return false;
            }
            return ($this->stmts->pdo()->errorInfo()[0] ?? null) === '25P02';
        } catch (\PDOException $e) {
            return pdoErrorCodes($e)['sqlstate'] === '25P02';
        }
    }

    /**
     * Release the owned connection EXACTLY ONCE (idempotent). PHP's single `\PDO` is never dropped
     * mid-process (there is no pool to return to), so release RESETS the transactional state: if the
     * connection is `destroy`ed (a COMMIT/ROLLBACK that itself raised left an open tx) a best-effort
     * `ROLLBACK` clears it so the connection is not left poisoned with a dangling transaction — the
     * leak-guard the #78 audit fixed. Called by the combinator's `finally`; never inside
     * `commit`/`rollback`.
     */
    // @implements TX-15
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
            // Only after a tx-control statement of this transaction ran: any other open transaction is the
            // application's.
            try {
                $this->stmts->control('ROLLBACK');
            } catch (\Throwable) {
                $this->stmts->abandoned = true;
            }
        }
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
// @implements GEN-13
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
     * The SQL-level middlewares a statement goes through, in order.
     *
     * @param list<callable(string, list<mixed>, callable):mixed>|callable():list<callable(string, list<mixed>, callable):mixed> $stackOrSource
     *        a FIXED stack (Phase A / a constant source) or a {@see MiddlewareStackSource} closure
     *        resolved at each `wrap` (Phase D — the ambient/per-scope registry).
     */
    // @implements GEN-13
    public function __construct(array|callable $stackOrSource = [])
    {
        if (is_array($stackOrSource)) {
            $fixed = array_values($stackOrSource);
            $this->source = static fn (): array => $fixed;
        } else {
            $this->source = $stackOrSource;
        }
    }

    /** Is the chain empty RIGHT NOW (⇒ this `wrap` is a guaranteed passthrough)? */
    // @implements GEN-13
    public function isEmpty(): bool
    {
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
    // @implements GEN-13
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
 * The execution context threaded through the leaf transport and the central execute/run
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
// @implements MW-4
class ExecutionContext
{
    /**
     * The context statements run on: the driver, the middleware chain, and the pinned transaction or read-only marker.
     *
     * @param Connection|null $pinned the pinned tx connection (present ⇒ tx-scoped ctx; every statement
     *        of the tx's own database (an unnamed one, or one naming that database) resolves it).
     * @param bool $readOnly the READ-ONLY marker (Phase B / #85 write=tx guard — mirror v1 `withWriter` /
     *        the TS `withReadOnly` ALS marker / rust/go/py `read_only`): a write in a read-only-scoped ctx
     *        is REJECTED ({@see WriteInReadOnlyContextError}). Derived via {@see withReadOnly()}.
     */
    // @implements MW-4
    public function __construct(
        private readonly PdoDriver $driver,
        public readonly MiddlewareChain $middleware,
        private readonly ?Connection $pinned = null,
        private readonly bool $readOnly = false,
    ) {
    }

    /** The primary driver (the non-tx provider; the tx path never fans out on PHP's single \PDO). */
    // @implements MW-4
    public function driver(): PdoDriver
    {
        return $this->driver;
    }

    /** `$sql`, written by hand, ran on this ctx, or `$failed`: in a transaction it may have ended it. */
    // @implements TX-1, TX-2
    public function ranByHand(string $sql, bool $failed = false): void
    {
        if ($this->pinned instanceof TxConnectionAdapter) {
            $this->pinned->ranByHand($sql, $failed);
        }
    }

    /**
     * The identity a transaction pinned for this ctx is keyed by ({@see TxAmbient}): the single `\PDO` its
     * transactions open on. Every ctx over that `\PDO` — each {@see Context::forPdo()} of it, every
     * derivation — shares that connection and so its transaction; a ctx over another `\PDO` does not.
     */
    // @implements TX-10-2
    public function pinOwner(): object
    {
        return $this->driver->pdo();
    }

    /** The database the transactions of this ctx open on, `null` for the default one. */
    // @implements GEN-6
    public function connectionName(): ?string
    {
        return null;
    }

    /** The connection the application gave the transaction of this ctx ({@see TransactionOptions::$connection}). */
    public AcquiredConnection|\PDO|null $given = null;

    /** Does the ctx run outside the transactions that are open? */
    public bool $outside = false;

    /** Is this a tx-scoped ctx (a pinned connection is present)? */
    // @implements TX-9
    public function inTransaction(): bool
    {
        return $this->pinned !== null;
    }

    /** Did the CALLER begin a transaction on its own `\PDO`? */
    // @implements TX-9
    public function callerTransaction(): bool
    {
        return $this->driver->pdo()->inTransaction();
    }

    /**
     * The pinned tx connection (present ⇒ tx-scoped ctx; every statement of the tx's own database (an unnamed one, or one naming that database) 
     * resolves it), or `null`. The sanctioned accessor for the {@see connectionFor()} extension point
     * (Phase C: the routing subclass {@see RoutingExecutionContext} reads it so STEP 1 — the tx pin — is
     * resolved BEFORE reader/writer/named-DB routing, and a statement naming a DIFFERENT database than
     * the transaction opened on is rejected there rather than routed). Protected: only a ctx subclass resolving
     * `connectionFor` needs it.
     */
    // @implements RW-1
    protected function pinnedConnection(): ?Connection
    {
        return $this->pinned;
    }

    /**
     * Is this a READ-ONLY-scoped ctx (Phase B / #85 write=tx guard)? A write here is REJECTED
     * ({@see WriteInReadOnlyContextError}). Derived via {@see withReadOnly()}.
     */
    // @implements RW-3
    public function readOnly(): bool
    {
        return $this->readOnly;
    }

    /**
     * Derive a READ-ONLY-scoped ctx (mirror v1 `withWriter` / the TS `withReadOnly` / rust/go/py
     * `with_read_only`): reads are allowed, but ANY write that passes the write check
     * ({@see checkWrite()}, which the write leaves of generated code do) is rejected with
     * {@see WriteInReadOnlyContextError}. A tx-scoped ctx INHERITS its pinned connection + driver +
     * middleware; a transaction() opened inside a read-only scope stays read-only (v1 parity).
     */
    // @implements RW-3
    public function withReadOnly(): ExecutionContext
    {
        return new ExecutionContext($this->driver, $this->middleware, $this->pinned, true);
    }

    /**
     * Resolve WHICH connection a statement runs on (§3): the tx-owned (pinned) connection, for every
     * statement of the tx's own database (a statement naming a DIFFERENT database is rejected); else the primary driver's connection. The reader/writer split and the named-DB registry live on the ROUTED
     * ctx ({@see RoutingExecutionContext}), so a statement that NAMES a database has nowhere to go here —
     * inside a transaction or out of it — and is LOUD, exactly as an unregistered name is on the routed
     * ctx ({@see ConnectionRegistry::pairFor()}). Running it on the primary connection instead would
     * execute it against a DIFFERENT database than its model declares, silently (#217).
     */
    // @implements RW-1, GEN-6
    public function connectionFor(StatementIntent $intent): Connection
    {
        // STEP 1: the tx-owned (pinned) connection, for every statement of the tx's own database — a statement
        // naming a DIFFERENT database is rejected, because it cannot be honored on the pin, so it is LOUD
        // rather than silently run there ({@see assertTxDbAgrees()}). This ctx holds ONE connection and no registry, so the
        // transaction opened on the default: every named statement disagrees.
        if ($this->pinned !== null) {
            if ($intent->db !== null) {
                assertTxDbAgrees($intent->db, null);
            }
            return $this->pinned;
        }
        if ($intent->db !== null) {
            assertRoutableNamedDb($intent->db, 'a single-connection (non-routed) execution context');
        }
        return $this->driver->connection();
    }

    /**
     * Derive a tx-scoped ctx pinning `$conn` (every statement of the tx's own database (an unnamed one, or one naming that database) 
     * resolves it while `$tx` is true). The
     * derived ctx shares the primary driver + middleware chain. The PHP analogue of the TS
     * `withConnection(conn, tx)` / go `WithTxConnection` / rust `with_tx_connection` / python
     * `with_connection`.
     */
    // @implements MW-4
    public function withConnection(Connection $conn, bool $tx): ExecutionContext
    {
        // A tx-scoped ctx INHERITS the read-only marker: a transaction() opened inside a read-only
        // scope is still read-only (v1 parity — withWriter reads never mutate).
        return new ExecutionContext($this->driver, $this->middleware, $tx ? $conn : null, $this->readOnly);
    }
}

/**
 * How a connection reads the rows of one statement beyond running it as it is written. `returning` is the plan a write
 * on MySQL, which has no RETURNING, gives the primary keys of its rows by (the `keys` of the `writeReturningSQL` leaf,
 * its reads complete; {@see MysqlReturning}); `binary` the passthrough columns whose bytes are read as their base64
 * text ({@see PreparedStatements::binaryRead()}). A statement may have both. With `cells`, the caller takes the rows of
 * a statement that has neither as lists of cells: it does where no middleware is to see them.
 *
 * @internal
 */
// @implements GEN-12
final class ReadSpec
{
    /**
     * @param list<string> $binary
     * @param array{model: string, columns: list<array{0: string, 1: mixed}>}|null $fields on PostgreSQL, the declared columns, of
     *        which a number or a boolean may be a `BIT`
     * @param bool $byHand the application wrote the statement ({@see rawExecute()}): on MySQL a number of a condition goes as a text
     */
    // @implements GEN-12, COL-8-2
    public function __construct(
        public readonly ?\stdClass $returning,
        public readonly array $binary,
        public readonly ?Cells $cells = null,
        public readonly ?array $fields = null,
        public readonly bool $byHand = false,
    ) {
    }

    /** Of a statement written by hand. */
    // @implements COL-8-2
    public static function byHand(): ReadSpec
    {
        static $spec = new ReadSpec(null, [], null, null, true);
        return $spec;
    }
}

/**
 * Asks a connection for rows as lists of cells: it sets `names`, the column of each cell. Left null, the rows are the
 * records they are without it.
 *
 * @internal
 */
final class Cells
{
    /** @var list<int|string>|null */
    public ?array $names = null;
}

/**
 * What a statement needs from the connection provider (§3): whether it writes (so it must go to a
 * writer / the tx-owned connection, never a read replica), an optional named DB (multi-DB routing,
 * Phase B), and whether it is a tx-CONTROL statement (Phase D #96 — BEGIN/COMMIT/ROLLBACK/isolation-SET
 * vs. a data write). Phase A resolves only `write` (tx-owned vs. primary) and ignores `db` (single DB);
 * the fields are in the contract now so B/C/D extend the resolver — not the seam.
 *
 * @internal
 */
// @implements RW-1, CRUD-4-1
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
     * @param ReadSpec|null $readSpec how the connection reads the statement's rows beyond running it; null ⇒ as it is
     *        written.
     */
    // @implements RW-1, CRUD-4-1
    public function __construct(
        public readonly bool $write = false,
        public readonly ?string $db = null,
        public readonly bool $control = false,
        public readonly ?ReadSpec $readSpec = null,
    ) {
    }

    /** A read intent (write=false, primary DB). */
    // @implements RW-1
    public static function read(): StatementIntent
    {
        static $read = new StatementIntent(false);
        return $read;
    }

    /** A write intent (write=true, primary DB). */
    // @implements RW-1
    public static function write(): StatementIntent
    {
        static $write = new StatementIntent(true);
        return $write;
    }

    /** A tx-CONTROL intent (write=true so it resolves the tx-owned connection; `control` tagged). */
    // @implements RW-1
    public static function control(): StatementIntent
    {
        static $control = new StatementIntent(true, null, true);
        return $control;
    }
}

// ── The central seam (§2) — the ONLY place SQL meets a connection ─────────────

/**
 * Central READ seam: ① middleware chain, ② resolve the connection, ③ execute. Every read (primary
 * read node, relation batch, tx-body SELECT/RETURNING) funnels through here.
 *
 * @param list<mixed> $params
 * @return list<\stdClass>
 * @internal
 */
// @implements RW-1, GEN-13
function execute(ExecutionContext $ctx, string $sql, array $params, ?StatementIntent $intent = null): array
{
    OpenRanges::$inFibers === [] || OpenRanges::check();
    $intent ??= StatementIntent::read();
    $conn = $ctx->connectionFor($intent);
    if ($ctx->middleware->isEmpty()) {
        return $intent->readSpec === null ? $conn->execute($sql, $params) : $conn->execute($sql, $params, $intent->readSpec);
    }
    $spec = $intent->readSpec;
    /** @var list<\stdClass> */
    return $ctx->middleware->wrap($sql, $params, $spec === null ? $conn->execute(...) : static fn (string $s, array $p): array => $conn->execute($s, $p, $spec));
}

/**
 * Central WRITE seam: ① middleware chain, ② resolve the connection, ③ run. Every data-mutating write
 * funnels through here. Runtime tx-control (BEGIN/COMMIT/ROLLBACK/isolation-SET) funnels through the
 * sibling {@see TxControl} seam (its terminal is `exec()`, not a prepared statement) — both are
 * middleware-visible (Phase D #96).
 *
 * @param list<mixed> $params
 * @internal
 */
// @implements RW-1, GEN-13
function run(ExecutionContext $ctx, string $sql, array $params, ?StatementIntent $intent = null): RunInfo
{
    OpenRanges::$inFibers === [] || OpenRanges::check();
    $intent ??= StatementIntent::write();
    $conn = $ctx->connectionFor($intent);
    $byHand = $intent->readSpec !== null && $intent->readSpec->byHand;
    if ($ctx->middleware->isEmpty()) {
        return $byHand ? $conn->run($sql, $params, true) : $conn->run($sql, $params);
    }
    /** @var RunInfo */
    return $ctx->middleware->wrap($sql, $params, $byHand ? static fn (string $s, array $p): RunInfo => $conn->run($s, $p, true) : $conn->run(...));
}

/**
 * The statements that begin and end a transaction (the runtime `BEGIN`/`COMMIT`/`ROLLBACK` + isolation `SET`). They pass the
 * middlewares, and what counts is the answer of the connection, not that of a middleware: a transaction whose BEGIN did not
 * reach it does not begin, and one whose COMMIT did not is rolled back. They run by `exec()`
 * ({@see PdoTxConnection::control()}), and no write=tx check ({@see checkWrite()}) runs before them.
 *
 * @internal
 */
// @implements MW-1-1, MW-4, TX-4
final class TxControl
{
    /** The BEGIN ran. */
    public bool $begun = false;
    /** The transaction is open on the connection: neither a COMMIT nor a ROLLBACK ran since its BEGIN. */
    public bool $open = false;
    /** Did a middleware pass the last statement on? */
    private bool $sent = false;

    // @implements MW-1-1
    public function __construct(private readonly ExecutionContext $ctx, private readonly TxConnectionAdapter $conn)
    {
    }

    /** Run `$sql` on the connection itself; `$opens`: is the transaction open once it ran? */
    // @implements TX-13
    private function send(string $sql, bool $opens): void
    {
        $this->sent = true;
        try {
            $this->conn->control($sql);
        } catch (\Throwable $failure) {
            // SQLite refuses the ROLLBACK of a transaction it has undone, on a connection that is fine
            if (isConnectionError($failure) || !$this->conn->rolledBack()) {
                throw $failure;
            }
        }
        $this->open = $opens;
        $this->begun = $this->begun || $opens;
    }

    /** Send `$sql` through the middlewares. The failure of the connection is thrown, whatever a middleware made of it. */
    // @implements MW-1-1
    private function pass(string $sql, bool $opens): bool
    {
        $this->sent = false;
        if ($this->ctx->middleware->isEmpty()) {
            $this->send($sql, $opens);
            return true;
        }
        $failure = null;
        $this->ctx->middleware->wrap($sql, [], function (string $s, array $p) use ($opens, &$failure): RunInfo {
            $failure = null;
            try {
                $this->send($s, $opens);
            } catch (\Throwable $e) {
                $failure = $e;
                throw $e;
            }
            return new RunInfo(0, 0); // the statement affects no reportable rows
        });
        if ($failure !== null) {
            throw $failure;
        }
        return $this->sent;
    }

    /**
     * The isolation `SET` and the BEGIN, in their order: MySQL takes the `SET` before it, PostgreSQL after.
     *
     * @param list<string> $before
     * @param list<string> $after
     */
    // @implements MW-1-1, TX-10
    public function begin(array $before, array $after): void
    {
        foreach ([...$before, 'BEGIN', ...$after] as $sql) {
            if (!$this->pass($sql, $this->open || $sql === 'BEGIN')) {
                throw self::notPassedOn($sql);
            }
        }
    }

    /** COMMIT. The caller undoes a transaction whose COMMIT failed ({@see undo()}). */
    // @implements MW-1-1, TX-4
    public function commit(): void
    {
        OpenRanges::check();
        if ($this->pass('COMMIT', false)) {
            return;
        }
        try {
            $this->rollbackUnseen();
        } catch (\Throwable) {
            // It stays open
        }
        throw self::notPassedOn('COMMIT');
    }

    /** ROLLBACK, when the transaction is open. One no middleware passes on runs on the connection itself, unseen by the middlewares of the application. */
    // @implements MW-1-1, TX-4
    public function rollback(): void
    {
        if (!$this->open) {
            return;
        }
        try {
            $this->pass('ROLLBACK', false);
        } finally {
            if (!$this->sent) {
                $this->rollbackUnseen();
            }
        }
    }

    /** A ROLLBACK the middlewares of the application do not see: the logger alone reports it. */
    // @implements CONF-3, MW-1-1
    private function rollbackUnseen(): void
    {
        (new MiddlewareChain(currentRegistry()->loggerHooks()))->wrap('ROLLBACK', [], function (string $s): RunInfo {
            $this->send($s, false);
            return new RunInfo(0, 0);
        });
    }

    /** End a transaction that failed. A failure of its ROLLBACK does not mask the first one: it stays open. */
    // @implements TX-4
    public function undo(): void
    {
        try {
            $this->rollback();
        } catch (\Throwable) {
        }
    }

    /** The failure of a transaction whose `$sql` a middleware answered in the place of the database. */
    // @implements MW-1-1
    private static function notPassedOn(string $sql): \RuntimeException
    {
        return new \RuntimeException(
            ($sql === 'COMMIT' ? 'The transaction was rolled back, and nothing was saved' : 'The transaction did not begin')
            . ": a middleware did not pass '{$sql}' on to the database."
        );
    }
}

// ── Backward-compat wrappers (§6) ──────────────────────────────────────────────

/**
 * Backward-compat factory (§6) + the raw-`\PDO`-or-ctx coercion the public entry points accept, so
 * every existing caller (conformance / livedb / bench / unit) that threads a raw `\PDO` keeps working
 * byte-identically while the ctx-threaded internals funnel every SQL through the seam.
 */
// @implements MW-4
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
    // @implements GEN-13
    public static function ambientChain(): MiddlewareChain
    {
        return self::$ambientChain ??= new MiddlewareChain(activeSqlMiddlewares(...));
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
    // @implements TX-8-2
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
    // @implements MW-4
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
// @implements TX-10, API-1
final class TxDecision
{
    // @implements TX-10
    public function __construct(
        public readonly bool $rollback,
        public readonly mixed $value,
    ) {
    }
}

/**
 * The COMMIT decision (the tx's owned connection commits, then `$value` returns).
 */
// @implements TX-10, API-1
function commit(mixed $value): TxDecision
{
    return new TxDecision(false, $value);
}

/**
 * The (non-error) ROLLBACK decision (the tx's owned connection rolls back, then `$value` returns — a
 * legitimate gate short-circuit).
 */
// @implements TX-10, API-1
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
 * @param bool $committed set when a failure comes after the COMMIT ran: the retry does not run the body again
 */
// @implements TX-10-1, TX-10-2, TX-4, TX-11, TX-13, API-1
function withTransactionDecided(ExecutionContext $ctx, callable $body, array $before = [], array $after = [], int $checkAttempts = 0, bool &$committed = false, bool &$begun = true): mixed
{
    // NESTED-TX JOIN (mirror the TS withTransactionAsync / v1 :2794): already inside a tx on this ctx's
    // owner ⇒ join the outer. No new connection, no BEGIN/COMMIT, and the decision is the outer's.
    $outer = outerTransaction($ctx);
    if ($outer !== null) {
        return runWithPinnedContext($outer, static fn (): mixed => $body($outer)->value); // the innermost one meanwhile
    }

    // Acquire the owned tx connection handle — NO SQL issued yet (Phase D #96): the prelude + BEGIN are
    // issued THROUGH the seam below, on the pinned connection, so a middleware observes them.
    OpenRanges::check();
    $tx = $ctx->driver()->beginTx($checkAttempts, $ctx->given !== null);
    $adapter = new TxConnectionAdapter($tx);
    $txCtx = $ctx->withConnection($adapter, true);

    // The transaction is cleared from the connection unless a COMMIT/ROLLBACK that COMPLETED on it ended it.
    $control = new TxControl($ctx, $adapter);
    // Pin the tx-scoped ctx as the AMBIENT context of its owner for the body's duration (restored on
    // exit) so an operation issued inside `$body` on the outer ctx still JOINs this tx via currentContext().
    // Set BEFORE issuing BEGIN so a middleware observing BEGIN sees a consistent in-tx ambient state.
    $range = OpenRanges::enter('a transaction');
    $prevAmbient = TxAmbient::set($txCtx);
    $refused = false;
    try {
        // The isolation prelude + BEGIN, which the middlewares observe. A failure after the BEGIN ran leaves a transaction
        // to end; the finally clears a connection on which that failed, and the handle is still released EXACTLY once.
        try {
            $control->begin($before, $after);
        } catch (\Throwable $failure) {
            $begun = $control->begun;
            // SQLite refuses the BEGIN inside a transaction of the application, which goes on
            $refused = !$begun && str_contains($failure->getMessage(), 'cannot start a transaction within a transaction');
            $control->undo();
            throw $failure;
        }

        try {
            try {
                $decision = $body($txCtx);
            } finally {
                $committed = $adapter->saved;
            }
        } catch (\Throwable $e) {
            // A body error rolls back (BEST-EFFORT) then re-raises the ORIGINAL failure.
            $control->open = $control->open && !$adapter->endedByOwn;
            $control->undo();
            throw $e;
        }
        $control->open = $control->open && !$adapter->endedByOwn;
        if ($adapter->lost && !$decision->rollback) {
            $control->undo();
            throw new TransactionRolledBackError($adapter->failure(), true);
        }
        if ($adapter->endedByOwn) {
            return $decision->value;
        }
        if ($decision->rollback) {
            // A legitimate non-error rollback (e.g. a gate short-circuit): roll back, return the value.
            $control->rollback();
            return $decision->value;
        }
        // The body handled the failure of a statement and returned; the transaction may be gone with it.
        $failure = $adapter->failure();
        if ($failure !== null && $adapter->rolledBack()) {
            $control->rollback();
            throw new TransactionRolledBackError($failure);
        }
        $aborted = $failure !== null && $adapter->aborted();
        try {
            $control->commit();
        } catch (\Throwable $e) {
            $committed = $committed || !$control->open; // a middleware can fail after the COMMIT ran
            $control->undo();
            throw $e;
        }
        if ($aborted) {
            throw new TransactionRolledBackError($failure, true);
        }
        return $decision->value;
    } finally {
        // Restore the prior ambient BEFORE releasing (symmetric unwinding), then the SINGLE release
        // point — runs on every path (success, body error, throwing commit/rollback).
        if (OpenRanges::leave($range)) {
            TxAmbient::restore($prevAmbient);
        }
        $adapter->end();
        if ($control->open || (!$control->begun && !$refused)) {
            $tx->markUnusable();
        }
        $tx->release($control->open);
    }
}

/**
 * Is a transaction open on `$pdo`? A yes of PDO is confirmed with the server, which runs the statement, or
 * refuses it in a transaction that failed (`25P02`).
 *
 * @internal
 */
// @implements TX-10-3
function hasOpenTransaction(\PDO $pdo): bool
{
    if (!$pdo->inTransaction()) {
        return false;
    }
    try {
        if ($pdo->query('SELECT 1') !== false) {
            return true;
        }
        $state = $pdo->errorInfo()[0];
    } catch (\PDOException $e) {
        $state = $e->errorInfo[0] ?? null;
    }
    return $state === '25P02';
}

// ── ctx propagation (§3) — the PHP-idiomatic ambient holder ────────────────────

/**
 * The transactions, `withWriter`s and request scopes that are open. What each of them sets for the process ({@see TxAmbient},
 * {@see ConnectionScope}, the binding of {@see Leaves::withTransport()}, the middlewares) is right as long as the last one
 * opened ends first, which only a Fiber that stops in one can break. So while it is stopped, nothing else sends a statement or
 * opens another ({@see check()}). Those opened in the main program, which does not stop, are only numbered.
 *
 * @internal
 */
// @implements TX-10, REQ-2
final class OpenRanges
{
    /** @var array<int, array{\WeakReference<\Fiber<mixed, mixed, mixed, mixed>>, string, bool}> those opened in a Fiber: the Fiber, which this does not keep alive (one given up is destroyed, which undoes its transaction), what it is, and whether one it was opened in has ended */
    public static array $inFibers = [];
    private static int $last = 0;

    /** Open one, `$what`; its number. */
    // @implements TX-10, REQ-2
    public static function enter(string $what): int
    {
        self::check();
        $fiber = \Fiber::getCurrent();
        if ($fiber !== null) {
            self::$inFibers[self::$last + 1] = [\WeakReference::create($fiber), $what, false];
        }
        return ++self::$last;
    }

    /**
     * End the one of that number. False when one it was opened in has ended before it: what that had set for the process was
     * put back then, and is not put back again.
     */
    // @implements TX-10, REQ-2
    public static function leave(int $number): bool
    {
        if (self::$inFibers === []) {
            return true;
        }
        $whole = !(self::$inFibers[$number][2] ?? false);
        unset(self::$inFibers[$number]);
        foreach (self::$inFibers as $n => $_) {
            self::$inFibers[$n][2] = self::$inFibers[$n][2] || $n > $number;
        }
        return $whole;
    }

    /**
     * Fail when a statement sent now, or another one opened now, would run in what a stopped Fiber has open, or, once the
     * Fiber goes on, outside what that was opened in, which has ended.
     */
    // @implements TX-10, REQ-2
    public static function check(): void
    {
        foreach (self::$inFibers as [$by, $what, $ended]) {
            $stopped = $by->get()?->isSuspended() === true;
            if ($stopped || $ended) {
                throw new ConcurrentFiberError($what, !$stopped);
            }
        }
    }
}

/**
 * The AMBIENT (process-scoped) tx {@see ExecutionContext} holder — the PHP analogue of the TS
 * `AsyncLocalStorage` / python's `contextvars.ContextVar` (§3 table). PHP is 1-request-1-process
 * (no threads, no async continuation), so a process-scoped holder is the honest, race-free
 * equivalent: there is no concurrent execution scope to leak into ({@see OpenRanges} keeps Fibers from being one).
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
 *
 * @internal
 */
// @implements TX-10-2
final class TxAmbient
{
    /** @var array<int, array<string, ExecutionContext>> the pinned ctxs by owner (its object id) and database, the innermost last. */
    private static array $pins = [];

    /** Pin `$ctx` under its owner; return ALL the PRIOR pins (for symmetric restore). */
    // @implements TX-10-2
    public static function set(ExecutionContext $ctx): array
    {
        $prev = self::$pins;
        $owner = spl_object_id($ctx->pinOwner());
        $name = effectiveConnection($ctx->connectionName());
        unset(self::$pins[$owner][$name]);
        self::$pins[$owner][$name] = $ctx;
        return $prev;
    }

    /**
     * Restore previously-{@see set()} pins (the `finally`-side unwind).
     *
     * @param array<int, array<string, ExecutionContext>> $prev
     */
    // @implements TX-10-2
    public static function restore(array $prev): void
    {
        self::$pins = $prev;
    }

    /** The ctx pinned for `$ctx`'s owner in THIS scope, or `null`: that of the database `$db` names, else the innermost. */
    // @implements TX-10-2, GEN-6
    public static function for(ExecutionContext $ctx, ?string $db = null): ?ExecutionContext
    {
        $pins = self::$pins === [] || $ctx->outside ? [] : self::$pins[spl_object_id($ctx->pinOwner())] ?? [];
        return ($db === null ? null : $pins[effectiveConnection($db)] ?? null) ?? ($pins === [] ? null : end($pins));
    }

    /** The transaction open on the database `$db` for `$ctx`'s owner, or `null`. */
    // @implements TX-10-2, GEN-6
    public static function transaction(ExecutionContext $ctx, ?string $db): ?ExecutionContext
    {
        $pinned = self::$pins[spl_object_id($ctx->pinOwner())][effectiveConnection($db)] ?? null;
        return $pinned?->inTransaction() === true ? $pinned : null;
    }

    /**
     * Every ctx pinned in THIS scope, whatever its owner.
     *
     * @return list<ExecutionContext>
     */
    // @implements TX-10-2, RW-3
    public static function pinned(): array
    {
        return array_merge(...array_map(array_values(...), array_values(self::$pins)));
    }
}

/**
 * The ctx pinned for `$ctx`'s owner in THIS execution scope (a tx-scoped ctx inside a
 * {@see withTransactionDecided()} body, or a ctx {@see runWithPinnedContext()} pinned), or `null`. A
 * callee handed the outer ctx resolves the tx-owned connection through it; a ctx with another owner
 * never sees it. The PHP analogue of the TS `currentPinnedAsyncConnection(owner)`.
 *
 * @internal
 */
// @implements TX-10-2
function currentContext(ExecutionContext $ctx): ?ExecutionContext
{
    return TxAmbient::for($ctx);
}

/**
 * The transaction already open on the database of `$ctx`, for its owner, in THIS execution scope, or `null`. A
 * transaction opened inside it JOINS it; a statement on `$ctx` runs on its connection.
 *
 * @internal
 */
// @implements TX-10-2
function outerTransaction(ExecutionContext $ctx): ?ExecutionContext
{
    return TxAmbient::transaction($ctx, $ctx->connectionName());
}

/**
 * Run `$fn` with `$ctx` pinned as the ambient ctx of its owner for THIS scope (restored on exit). Every
 * {@see currentContext()} for that owner inside `$fn` returns `$ctx`. The PHP analogue of python's
 * `run_with_pinned_context` — used by the read-only guard test to pin a derived read-only ctx around
 * a nested write.
 *
 * @param callable():mixed $fn
 * @internal
 */
// @implements RW-3
function runWithPinnedContext(ExecutionContext $ctx, callable $fn): mixed
{
    $range = OpenRanges::enter($ctx->inTransaction() ? 'a transaction' : 'a withWriter');
    $prev = TxAmbient::set($ctx);
    try {
        return $fn();
    } finally {
        if (OpenRanges::leave($range)) {
            TxAmbient::restore($prev);
        }
    }
}

// ── The write=tx GUARD seam (Phase B / #85) ────────────────────────────────────

/**
 * Is THIS execution scope a READ-ONLY context? Reads every pinned ctx's read-only marker: like the TS
 * `readOnlyStore`, the marker belongs to the scope, not to one context.
 *
 * @internal
 */
// @implements RW-3
function ambientReadOnly(): bool
{
    foreach (TxAmbient::pinned() as $pinned) {
        if ($pinned->readOnly()) {
            return true;
        }
    }
    return false;
}

/**
 * Enforce the write=tx guard: a write runs only inside an open transaction of `$ctx` — the connections the statement
 * itself would run on, so a transaction of another configuration does not count. A transaction the caller began on its
 * own `\PDO` does. A transaction is open only while its body runs (its ctx is pinned for the owner): the ctx of a
 * transaction that has ended does not count. A read-only scope is checked FIRST (v1 order). Called at every write
 * ENTRY before any SQL is issued.
 *
 * @internal
 */
// @implements TX-9, RW-3
function checkWrite(ExecutionContext $ctx, string $operation, ?string $model = null): void
{
    $pinned = TxAmbient::for($ctx);
    $active = $pinned ?? $ctx;
    checkWriteAllowed($operation, $model, $pinned?->inTransaction() === true || $active->callerTransaction(), $active->readOnly() || ambientReadOnly());
}

// ── The PUBLIC user-controlled transaction boundary (Phase B-core / #86, PHP) ──

/**
 * **The public user-controlled transaction boundary** (#85, PHP port of the TS `transaction` / rust
 * `transaction` / go `Transaction` / python `transaction`) — the REAL transaction feature v2 was
 * missing. `transaction($ctx, $fn, $options?, $dialectName?)` opens ONE boundary the caller wraps
 * around MULTIPLE arbitrary operations so they commit or roll back TOGETHER. An application opens it on the
 * configured database with `DBModel::transaction()` and calls the generated methods inside:
 *
 * ```php
 * DBModel::transaction(static function () use ($repo): void {
 *     $user = $repo::findUnique('ann@example.com');
 *     $repo::update($user->id, 'Anne');
 * });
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
 * ({@see currentContext()}). Every operation `$fn` issues — a write via the write seam (after
 * {@see checkWrite()}), a read via the read seam — detects that ambient pinned ctx and runs
 * its statements on THAT connection **without opening its own BEGIN/COMMIT** (the nested-join). So N
 * operations inside one `transaction($fn)` produce exactly ONE BEGIN + ONE COMMIT on ONE connection.
 * Outside a `transaction($fn)` the ambient pin is absent, so {@see checkWrite()} rejects a bare write
 * ({@see WriteOutsideTransactionError}).
 *
 * NESTED `transaction()` joins the outer through {@see withTransactionDecided()} (one physical
 * BEGIN/COMMIT; an inner error rolls back the WHOLE tx). Isolation/retry/rollbackOnly options on a
 * nested call are IGNORED (the outer owns them; an isolation level SQLite cannot honor is still
 * rejected before anything runs). Mirrors v1 `DBModel.transaction` :2794-2797.
 *
 * @param callable():mixed $fn
 */
// @implements TX-10, TX-10-1, TX-10-2, TX-1, TX-11
function transaction(
    ExecutionContext $ctx,
    callable $fn,
    ?TransactionOptions $options = null,
    string $dialectName = 'postgres',
): mixed {
    static $default = new TransactionOptions();
    $opts = $options ?? $default;

    // Validate + build the isolation prelude BEFORE acquiring a connection (fail-closed: SQLite + a
    // level is a hard error; an unsupported isolation must not open a tx it can't honor).
    [$before, $after] = isolationPrelude($dialectName, $opts->isolation);

    // A retry re-runs the body on a FRESH connection, which only a transaction this call opens has. A
    // call nested in a transaction already open on this ctx's owner JOINS it (withTransactionDecided):
    // its failure is the outer transaction's, so it is not re-run inside that failed transaction.
    $retryLimit = 1;
    $outer = outerTransaction($ctx);
    if ($opts->connection !== null) {
        $of = $outer ?? $ctx;
        if ($opts->connection !== $of->given && $opts->connection !== $of->driver()->pdo()) {
            throw new \LogicException('transaction(): the connection option is a different connection from ' . ($outer === null ? "the context's" : "the enclosing transaction's"));
        }
    }
    if ($outer === null) {
        // A transaction the application opened on its own `\PDO` stays the application's: transaction() is refused.
        if (hasOpenTransaction($ctx->driver()->pdo())) {
            throw new \LogicException('transaction(): the connection has a transaction open that transaction() did not start');
        }
        if ($opts->retryOnError && $opts->retryLimit >= 1) {
            $retryLimit = $opts->retryLimit;
        }
    }

    $attempt = 0;
    // Set when the previous attempt failed with a connection error: this attempt then runs only on a
    // connection that passed a probe, at most $retryLimit tried ({@see PdoDriver::beginTx()}).
    $checkAttempts = 0;
    $replaced = false;
    while (true) {
        $attempt++;
        $begun = true;
        // ONE attempt on a FRESH owned connection. `$fn` reads the pinned tx ctx from the ambient
        // holder (TxAmbient::set inside withTransactionDecided), so every op JOINs this one connection.
        $bodyReturned = false;
        $committed = false;
        $body = static function (ExecutionContext $txCtx) use ($fn, $opts, &$bodyReturned): TxDecision {
            $value = $fn();
            $bodyReturned = true;
            // rollbackOnly (dry-run): ROLLBACK but still return the body value — no committed change.
            return $opts->rollbackOnly ? rollbackWith($value) : commit($value);
        };

        try {
            return withTransactionDecided($ctx, $body, $before, $after, $checkAttempts, $committed, $begun);
        } catch (WriteOutsideTransactionError | WriteInReadOnlyContextError $e) {
            // A guard rejection is a programming error, never retryable — re-throw immediately.
            throw $e;
        } catch (\Throwable $error) {
            // PARITY (go `mapSqliteError` → `SqlFailure.Unwrap()` classified by `IsRetryableTxError` /
            // rust / py): map a RAW \PDOException into the `SqlFailure` envelope so the retry classifier
            // reads the TYPED SQLSTATE/errno THROUGH `$wrapped`/getPrevious() — the SAME envelope
            // go/rust/py classify through. A live PG 40001 / MySQL 1213 (raised at COMMIT as a raw
            // \PDOException) thus flows through `SqlFailure::fromPdo` here, making the wrapped chain
            // genuinely load-bearing on the live retry path (neuter it → this classification goes RED).
            // An already-mapped `SqlFailure` (e.g. surfaced by the write check) is left as-is.
            $failure = $error;
            if (!($failure instanceof SqlFailure) && $error instanceof \PDOException) {
                $failure = SqlFailure::fromPdo($error);
            }
            // The connection of the request may have broken while it was not used: nothing was sent before a BEGIN that
            // failed, so it is run once more on another one, whatever the retry options are.
            if (!$begun && !$replaced && $opts->connection === null && isConnectionError($failure)) {
                $replaced = true;
                $checkAttempts = max($opts->retryLimit, 2); // the one that broke may be there still
                $attempt--;
                continue;
            }
            // A failure after the body returned is the COMMIT stage (a rollbackOnly tx has none). A
            // connection error there may have reached the server after the COMMIT took effect, so
            // re-running the body could write twice: surface it. A serialization failure / deadlock at
            // COMMIT means the tx was not committed and stays retryable. #330 defect 2.
            $commitConnectionError = $bodyReturned && !$opts->rollbackOnly && isConnectionError($failure);
            if ($attempt < $retryLimit && $opts->retryOnError && !$committed && !$commitConnectionError
                && !($opts->connection !== null && isConnectionError($failure)) && isRetryableTxError($failure)) {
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
 * @internal
 */
// @implements TX-15
function withTransaction(ExecutionContext $ctx, callable $body): mixed
{
    return withTransactionDecided($ctx, static fn (ExecutionContext $txCtx): TxDecision => commit($body($txCtx)));
}
