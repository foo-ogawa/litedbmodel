<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * litedbmodel v2 SCP — LIVE PostgreSQL / MySQL PDO connections (WS7g, #36).
 *
 * The PHP leg of the coordinated cross-language live-DB validation pass. The leaf transport
 * binding ({@see Leaves::withTransport()}) takes ANY `\PDO`; this file opens one for each of the two
 * servers:
 *
 *   - Postgres ({@see PgLivePdo}): the `postgres`-tagged bundle renders `$N` placeholders (the
 *     Render final-pass), but PDO_pgsql binds `?` positionally (it does NOT translate `$N`). This
 *     subclass rewrites `$N`→`?` in `prepare()`/`exec()` before handing SQL to the real driver.
 *     RETURNING is native on PG, so a RETURNING row comes back through the normal fetch.
 *
 *   - MySQL: the `mysql`-tagged bundle renders `?` (native to PDO_mysql — no rewrite). MySQL 8.0 has NO
 *     `RETURNING`: a write that returns the primary keys of its rows carries what gives them
 *     ({@see MysqlReturning}). A statement of the application is sent as it is written, except a
 *     `DELETE … RETURNING`, whose rows are read before it ({@see MysqlReturning::deleted()}).
 *
 * Both run with PDO autocommit ON so the runtime's explicit `BEGIN`/`COMMIT`/`ROLLBACK` envelope
 * (issued by the tx combinator through the seam) drives a REAL transaction on the live DB.
 */
// @implements CONF-1, CONF-5
final class LiveDb
{
    /** Connect to a live Postgres, returning a placeholder-adapting `\PDO`. */
    // @implements CONF-5, CONF-5-1
    public static function postgres(string $host, int $port, string $user, string $password, string $dbname): \PDO
    {
        return PdoPoolFactory::connectFromConfig(resolveConnectionConfig(new ConnectionConfig(
            driver: 'postgres',
            host: $host,
            port: $port,
            database: $dbname,
            user: $user,
            password: $password,
        )));
    }

    /** Connect to a live MySQL. */
    // @implements CONF-1
    public static function mysql(string $host, int $port, string $user, string $password, string $dbname): \PDO
    {
        // 127.0.0.1 (not "localhost") forces a TCP connection to the published container port. The
        // connection is built by the one connection builder ({@see PdoPoolFactory::connectFromConfig()}).
        return PdoPoolFactory::connectFromConfig(resolveConnectionConfig(new ConnectionConfig(
            driver: 'mysql',
            host: $host,
            port: $port,
            database: $dbname,
            user: $user,
            password: $password,
        )));
    }

    /**
     * The attribute that makes a MySQL connection count the rows an UPDATE matched (CLIENT_FOUND_ROWS), as the other
     * languages' do, so an UPDATE that writes a row's own values reports it. PHP 8.4+ names it Pdo\Mysql::ATTR_FOUND_ROWS;
     * 8.1–8.3 have only PDO::MYSQL_ATTR_FOUND_ROWS.
     */
    // @implements RAW-2
    public static function mysqlFoundRows(): int
    {
        return \PHP_VERSION_ID >= 80400 ? \Pdo\Mysql::ATTR_FOUND_ROWS : \PDO::MYSQL_ATTR_FOUND_ROWS;
    }
}

/**
 * A `\PDO` that rewrites Postgres `$N` placeholders to `?` before the real driver sees them.
 * Render numbers `$1..$N` left-to-right, so a plain positional `?` swap preserves bind order.
 */
// @implements RAW-2
final class PgLivePdo extends \PDO
{
    // @implements RAW-2
    #[\ReturnTypeWillChange]
    public function prepare(string $query, array $options = []): \PDOStatement|false
    {
        return parent::prepare(StaticBundle::positionalPlaceholders($query), $options);
    }

    // @implements RAW-2
    #[\ReturnTypeWillChange]
    public function exec(string $statement): int|false
    {
        return parent::exec(StaticBundle::positionalPlaceholders($statement));
    }
}

/**
 * **MySQL has no `RETURNING`**: the one place in the PHP runtime that runs a write which returns the primary keys of
 * its rows there. What gives them is the `keys` of the `writeReturningSQL` leaf (the TS `_WrittenKeys`), made where the
 * statement is made, and run as it says (pool-executor.ts `mysqlReturning`):
 *
 *  - `before`: read, and the rows locked, first. None: the write is not run, and the answer is empty. Else the write
 *    runs, and the rows read are the answer.
 *  - `anchorSql`, when there is one, runs before the write: it fixes what the transaction sees, and `after` then binds
 *    the insert id alone. A duplicate key (`skipsDuplicate`) is a row that was left out: the answer is empty (MySQL
 *    rolls back only the statement).
 *  - `after`: read after the write. The rows are the answer.
 *  - neither: one row, `{ <idColumn>: <insert id> }`, or one of no column when `idColumn` is `""`.
 *  - `duplicates`, of a list, read once a duplicate failed the write: the text of a statement over the list, the first param
 *    of the write, or NULL. The rows of that one are its records, in order, that have the key of a row (`found`) or of
 *    another record, by any unique index; `keys` names the keys a record has in common with others. The write and `after`
 *    have three more params: the first and the last record they are of, and a JSON list of the numbers they leave out.
 *
 * `counted`: the write must write as many rows as were read. The statements run on the connection of the write, inside
 * its transaction — a write of the leaf runs only inside one ({@see checkWrite()}), so nothing here begins one for it.
 *
 * @internal
 */
// @implements CRUD-4, CRUD-4-1
final class MysqlReturning
{
    /** MySQL's duplicate-key error (ER_DUP_ENTRY). */
    public const ER_DUP_ENTRY = 1062;

    // @implements CRUD-4-1
    /**
     * Run the write `$sql` with `$params` on `$stmts`, the statements of its connection, and return the primary keys of
     * the rows it wrote as `$returning` says. Its reads are complete: their parts and params are those the statement takes.
     * The bytes in the `$binary` columns of the keys are read as their base64 text.
     *
     * @param list<mixed> $params
     * @return list<\stdClass>
     */
    // @implements CRUD-4-1, CRUD-3
    public static function rows(PreparedStatements $stmts, string $sql, array $params, \stdClass $returning, array $binary = []): array
    {
        if ($returning->before !== null) {
            $rows = self::keys($stmts, $returning->before->sql . $returning->before->tail, $returning->before->params, $binary);
            return $rows === [] ? $rows : self::checked($returning, $rows, $stmts->run($sql, $params)->changes, $sql);
        }
        if ($returning->anchorSql !== '') {
            $stmts->read($returning->anchorSql, []);
        }
        if ($returning->duplicates === null) {
            return self::inserted($stmts, $sql, $params, $returning, [], $binary) ?? [];
        }
        $rows = self::inserted($stmts, $sql, $params, $returning, [1, 0xffffffff, '[]'], $binary);
        if ($rows !== null) {
            return $rows;
        }
        [$found, $leftOut] = self::duplicates($stmts, $params[0], $returning->duplicates->sql);
        $rows = $leftOut === [] ? null : self::inserted($stmts, $sql, $params, $returning, [1, 0xffffffff, json_encode($leftOut, JSON_THROW_ON_ERROR)], $binary);
        if ($rows !== null) {
            return $rows;
        }
        // One is a duplicate by an index that was left out, or of a row written meanwhile.
        $without = json_encode($found, JSON_THROW_ON_ERROR);
        $written = [];
        $left = [];
        $halve = static function (int $first, int $last) use (&$left): void {
            $middle = intdiv($first + $last, 2);
            if ($first < $last) {
                array_push($left, [$middle + 1, $last], [$first, $middle]);
            }
        };
        $halve(1, (int) $stmts->read('SELECT JSON_LENGTH(?) AS n', [$params[0]])[0]->n);
        while ($left !== []) {
            [$first, $last] = array_pop($left);
            $rows = self::inserted($stmts, $sql, $params, $returning, [$first, $last, $without], $binary);
            if ($rows === null) {
                $halve($first, $last);
            } else {
                array_push($written, ...$rows);
            }
        }
        return $written;
    }

    /**
     * The numbers of the records of `$list`, the JSON the write takes, that have the key of a row, and of those with a record
     * before them that is not left out. `$ask` is `duplicates`.
     *
     * @return array{list<int>, list<int>}
     */
    // @implements CRUD-5-1
    private static function duplicates(PreparedStatements $stmts, mixed $list, string $ask): array
    {
        $found = $leftOut = $taken = [];
        $statement = $stmts->read($ask, [])[0]->text;
        foreach ($statement === null ? [] : $stmts->read(StaticBundle::writeScales($statement, [$list]), [$list]) as $row) {
            $keys = array_flip(explode(',', $row->keys));
            if ((int) $row->found === 1) {
                $found[] = (int) $row->n;
            }
            if ((int) $row->found === 1 || array_intersect_key($taken, $keys) !== []) {
                $leftOut[] = (int) $row->n;
            } else {
                $taken += $keys;
            }
        }
        return [$found, $leftOut];
    }

    /**
     * Insert the records `$of` says (`duplicates`), and the keys of the rows. `null`: a duplicate key, and nothing is written.
     *
     * @param list<mixed> $params
     * @param list<int|string> $of
     * @param list<string> $binary
     * @return list<\stdClass>|null
     */
    // @implements CRUD-4, CRUD-5-1
    private static function inserted(PreparedStatements $stmts, string $sql, array $params, \stdClass $returning, array $of, array $binary): ?array
    {
        try {
            $wrote = $stmts->run($sql, [...$params, ...$of]);
        } catch (\PDOException $e) {
            if ($returning->skipsDuplicate && ($e->errorInfo[1] ?? null) === self::ER_DUP_ENTRY) {
                return null; // Only the statement is rolled back.
            }
            throw $e;
        }
        if ($returning->duplicates !== null && $wrote->changes === 0) {
            return []; // It left out every record.
        }
        if ($returning->after !== null) {
            $bound = $returning->anchorSql === '' ? [...$returning->after->params, ...$of] : [$wrote->lastInsertRowid];
            return self::checked($returning, self::keys($stmts, $returning->after->sql . $returning->after->tail, $bound, $binary), $wrote->changes, $sql);
        }
        return [$returning->idColumn === '' ? new \stdClass() : (object) [$returning->idColumn => $wrote->lastInsertRowid]];
    }

    /**
     * `DELETE FROM t WHERE … RETURNING …` of the application's own SQL, run on `$stmts`: its rows, read and
     * locked before the DELETE (mysql-returning.ts `deleteReturning`), in the transaction the connection is in, or else in
     * one of their own, so that the rows read are the rows deleted. `null` for any other statement, which is sent as it
     * is. A connection on which that one could not be ended is given up, and the first failure is thrown. The other writes need the primary key of the table, which a text does not say: MySQL is sent their RETURNING,
     * and refuses it.
     *
     * @param list<mixed> $params
     * @return list<\stdClass>|null
     */
    // @implements CRUD-4, RAW-2-1, TX-4
    public static function deleted(PreparedStatements $stmts, string $sql, array $params): ?array
    {
        if (strncasecmp(substr($sql, strspn($sql, " \t\n\r\f\v"), 6), 'delete', 6) !== 0
            || preg_match('/^\s*(delete\s+from\s+(\S+)([\s\S]*?\swhere\s[\s\S]*))\sreturning\s([\s\S]+)$/i', $sql, $m) !== 1) {
            return null;
        }
        $before = (object) ['sql' => "SELECT {$m[4]} FROM {$m[2]}{$m[3]}", 'params' => $params, 'tail' => ' FOR UPDATE'];
        $returning = (object) ['idColumn' => '', 'before' => $before, 'after' => null, 'anchorSql' => '', 'counted' => true, 'skipsDuplicate' => false, 'duplicates' => null];
        // pdo_mysql answers from the server's status, so a transaction begun with `BEGIN` counts.
        if ($stmts->pdo()->inTransaction()) {
            return self::rows($stmts, $m[1], $params, $returning);
        }
        $stmts->control('BEGIN');
        try {
            $rows = self::rows($stmts, $m[1], $params, $returning);
        } catch (\Throwable $e) {
            try {
                $stmts->control('ROLLBACK');
            } catch (\Throwable) {
                $stmts->abandoned = true;
            }
            throw $e;
        }
        try {
            $stmts->control('COMMIT');
        } catch (\Throwable $e) {
            $stmts->abandoned = true;
            throw $e;
        }
        return $rows;
    }

    /**
     * The rows of a read of the keys, the bytes in the `$binary` columns as their base64 text.
     *
     * @param list<mixed> $params
     * @param list<string> $binary
     * @return list<\stdClass>
     */
    // @implements CRUD-4-1
    private static function keys(PreparedStatements $stmts, string $sql, array $params, array $binary): array
    {
        return $binary === [] ? $stmts->read($sql, $params) : $stmts->binaryRead($sql, $params, $binary);
    }

    /**
     * `$rows`, unless the write must write as many rows as were read (`counted`) and wrote `$affected`.
     *
     * @param list<\stdClass> $rows
     * @return list<\stdClass>
     */
    // @implements CRUD-4
    private static function checked(\stdClass $returning, array $rows, int $affected, string $sql): array
    {
        if ($returning->counted && count($rows) !== $affected) {
            throw new \RuntimeException("MySQL: the write wrote {$affected} row(s), and " . count($rows) . ' key(s) were read: \'' . substr($sql, 0, 60) . '…\'');
        }
        return $rows;
    }
}
