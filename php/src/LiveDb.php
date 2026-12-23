<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * litedbmodel v2 SCP — LIVE PostgreSQL / MySQL PDO drivers (WS7g, #36).
 *
 * The PHP leg of the coordinated cross-language live-DB validation pass. The leaf transport
 * binding ({@see Leaves::withTransport()}) already takes ANY `\PDO`; this file supplies two live `\PDO`
 * SUBCLASSES that adapt the two dialect divergences a raw PDO can't absorb, so the runtime stays
 * UNCHANGED:
 *
 *   - Postgres ({@see PgLivePdo}): the `postgres`-tagged bundle renders `$N` placeholders (the
 *     Render final-pass), but PDO_pgsql binds `?` positionally (it does NOT translate `$N`). This
 *     subclass rewrites `$N`→`?` in `prepare()`/`exec()` before handing SQL to the real driver.
 *     RETURNING is native on PG, so a RETURNING row comes back through the normal fetch.
 *
 *   - MySQL ({@see MysqlLivePdo} + {@see MysqlReturningStatement}): the `mysql`-tagged bundle
 *     renders `?` (native to PDO_mysql — no rewrite), but MySQL 8.0 has NO `RETURNING`. The
 *     statement emulates it at the seam (strip RETURNING → run the INSERT → re-select the
 *     AUTO_INCREMENT PK's columns) — the dialect-behavior-by-convention the WS6 TS ScpDialect uses.
 *
 * Both run with PDO autocommit ON so the runtime's explicit `BEGIN`/`COMMIT`/`ROLLBACK` envelope
 * (issued by the tx combinator through the seam) drives a REAL transaction on the live DB.
 */
final class LiveDb
{
    /** Connect to a live Postgres, returning a placeholder-adapting `\PDO`. */
    public static function postgres(string $host, int $port, string $user, string $password, string $dbname): \PDO
    {
        $dsn = "pgsql:host={$host};port={$port};dbname={$dbname}";
        return new PgLivePdo($dsn, $user, $password, [
            \PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION,
        ]);
    }

    /** Connect to a live MySQL, returning a RETURNING-emulating `\PDO`. */
    public static function mysql(string $host, int $port, string $user, string $password, string $dbname): \PDO
    {
        // 127.0.0.1 (not "localhost") forces a TCP connection to the published container port.
        $dsn = "mysql:host={$host};port={$port};dbname={$dbname}";
        return new MysqlLivePdo($dsn, $user, $password, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION] + MysqlLivePdo::options());
    }
}

/**
 * A `\PDO` that rewrites Postgres `$N` placeholders to `?` before the real driver sees them.
 * Render numbers `$1..$N` left-to-right, so a plain positional `?` swap preserves bind order.
 */
final class PgLivePdo extends \PDO
{
    #[\ReturnTypeWillChange]
    public function prepare(string $query, array $options = []): \PDOStatement|false
    {
        return parent::prepare(StaticBundle::positionalPlaceholders($query), $options);
    }

    #[\ReturnTypeWillChange]
    public function exec(string $statement): int|false
    {
        return parent::exec(StaticBundle::positionalPlaceholders($statement));
    }
}

/**
 * How ONE `?` of a recovering SELECT is bound: `lastId` = LAST_INSERT_ID(), `highId` = that plus the
 * affected count (the exclusive upper bound of the inserted id range), `json` = the batch payload
 * (`params[0]`) re-bound to the SELECT's own JSON_TABLE, `param` = the write's own bound param at
 * {@see ReselectBind::$index}.
 */
final class ReselectBind
{
    public function __construct(public readonly string $kind, public readonly int $index = 0)
    {
    }
}

/** The MySQL RETURNING recovery derived from a write's baked SQL + its PK hint. */
final class MysqlReselect
{
    /**
     * @param string             $writeSql  the write to execute — RETURNING clause and hint removed
     * @param string             $selectSql the recovering SELECT
     * @param list<ReselectBind> $binds     how to bind {@see $selectSql}'s `?`s
     * @param string|null        $written   how many rows the write wrote ({@see MysqlReturning::writtenRowCount}):
     *                                      'affected'; null ⇒ not countable
     * @param bool               $before    run the SELECT BEFORE the write (a DELETE's pre-image)
     * @param string             $anchorSql a consistent read run BEFORE the write in the same transaction
     *                                      ('' ⇒ none): a bulk INSERT's AUTO_INCREMENT ids are not
     *                                      consecutive, and anchoring the read view first hides the rows
     *                                      other sessions insert meanwhile (mysql-returning.ts `anchorSql`)
     * @param string             $lockSql   an UPDATE's lock-and-key step, run BEFORE the write ('' ⇒ none):
     *                                      `SELECT <pk> … WHERE <where> … FOR UPDATE` names — and locks —
     *                                      exactly the rows the UPDATE is about to write. Its rows are
     *                                      recovered by THOSE keys: {@see $selectSql} is then the head
     *                                      `SELECT <cols> FROM <table> WHERE (<pk>) IN ` that
     *                                      {@see MysqlReturning::keyedSelectSql} completes
     * @param list<ReselectBind> $lockBinds how to bind {@see $lockSql}'s `?`s
     * @param list<string>       $keyCols   the key columns {@see $lockSql} reads, in order (the declared PK)
     * @param bool               $duplicateIsSkip a single-row insert-or-ignore (mysql-returning.ts
     *                                      `duplicateIsSkip`): {@see $writeSql} is the PLAIN INSERT — its no-op
     *                                      `ON DUPLICATE KEY UPDATE c = c` tail removed — so a conflict on ANY
     *                                      unique key raises the duplicate-key error
     *                                      ({@see MysqlReturning::ER_DUP_ENTRY}) instead of silently doing
     *                                      nothing. That error IS the skipped conflict: MySQL rolls back only
     *                                      the statement, and the write returns []. No affected count is read
     *                                      and no lock is taken, so it holds under every isolation level.
     */
    public function __construct(
        public readonly string $writeSql,
        public readonly string $selectSql,
        public readonly array $binds,
        public readonly ?string $written = null,
        public readonly bool $before = false,
        public readonly string $anchorSql = '',
        public readonly string $lockSql = '',
        public readonly array $lockBinds = [],
        public readonly array $keyCols = [],
        public readonly bool $duplicateIsSkip = false,
    ) {
    }
}

/**
 * **MySQL has no `RETURNING`**: the one place in the PHP runtime that knows it.
 *
 * A write compiled for the `mysql` dialect carries the SAME ` RETURNING <cols>` tail as the PG /
 * SQLite bundles (the compilers are dialect-neutral about it), plus a strip-before-execute
 * block-comment hint naming the target's REAL primary key. MySQL parses neither, so this seam
 * STRIPS both and recovers the written rows with a SELECT keyed on whatever identifies them:
 *
 *  | write             | the rows are recovered by                                          | when   |
 *  |-------------------|--------------------------------------------------------------------|--------|
 *  | create            | the AUTO_INCREMENT range `[LAST_INSERT_ID, +affected)`, or the      | after  |
 *  |                   | client-supplied PK values pulled from the INSERT params by position |        |
 *  | createMany        | the AUTO_INCREMENT ids from LAST_INSERT_ID up that this transaction | after  |
 *  |                   | can see (a bulk INSERT's ids need not be consecutive), or the      |        |
 *  |                   | client-supplied PK tuples read back out of the SAME JSON payload    |        |
 *  | upsert / …Many    | EVERY column of the CONFLICT key (MySQL does not report the         | after  |
 *  |                   | conflicted-row id, so the AUTO_INCREMENT range is wrong when a row  |        |
 *  |                   | was UPDATED) — one column of a composite key names other rows too   |        |
 *  | insert-or-ignore  | as create, and ONLY the row it inserted (`;action=ignore`): it runs | after  |
 *  |                   | as the PLAIN INSERT, and a duplicate-key error is the conflict it   |        |
 *  |                   | skipped — it wrote nothing, so it returns nothing                   |        |
 *  | update            | the PK of every row its WHERE names, read and LOCKED (FOR UPDATE)   | lock + |
 *  |                   | before the write; the rows re-selected by those keys after it       | after  |
 *  | updateMany        | EVERY batch JOIN key column, re-bound from the SAME JSON payload    | after  |
 *  | delete/deleteMany | the write's OWN WHERE predicate, read and LOCKED (FOR UPDATE) —      | BEFORE |
 *  |                   | **before** the write; it must remove exactly those rows (affected)  |        |
 *
 * The recovering SELECT runs on the SAME connection as the write, and the steps run ATOMICALLY (inside
 * the open transaction, or their own BEGIN … COMMIT), so it sees the not-yet-committed rows — and a
 * DELETE's pre-image SELECT is inside the same transaction as the delete it describes.
 *
 * This class is the PHP member of a 5-language SSoT: `src/scp/makesql/mysql-returning.ts`
 * (`buildMysqlReselect`), `rust/litedbmodel_runtime/src/livedb.rs` (`build_mysql_reselect`),
 * `go/litedbmodel_runtime/livedb.go` (`buildMysqlReselect`) and
 * `python/litedbmodel_runtime/driver.py` (`_build_mysql_reselect`) derive the identical
 * write/select/bind triple, so no dialect leg can return a different row set.
 */
final class MysqlReturning
{
    /** MySQL's duplicate-key error (ER_DUP_ENTRY): the conflict a {@see MysqlReselect::$duplicateIsSkip} write skipped. */
    public const ER_DUP_ENTRY = 1062;

    /** The strip-before-execute PK-hint comment marker. */
    private const PK_HINT_RE = '#\s*/\*scp:pk=[^*]*\*/#';

    /** Strip a PK-hint comment from a rendered SQL. */
    public static function stripPkHint(string $sql): string
    {
        return preg_replace(self::PK_HINT_RE, '', $sql) ?? $sql;
    }

    /**
     * How a BATCH write reads its rows out of its ONE JSON payload (mysql-returning.ts `batchReads`): its
     * `JSON_TABLE(?, '$[*]' COLUMNS(…))` source with the alias it gives it, verbatim, and the expression
     * it reads each key-able column with — an updateMany's `ON u.<k> = <expr>`, an INSERT's SELECT list by
     * INSERT column position. The recovering SELECT reuses both as they are, so it compares every key
     * EXACTLY as the write did: a COLUMNS declaration alone does not say how (a JSON column is read both
     * as unquoted text and as a JSON value). null when the write reads no JSON_TABLE. A conjunct / select
     * item that does not parse leaves its column out — the caller fails it closed.
     *
     * @param  list<string> $insertCols
     * @return array{0: string, 1: array<string, string>}|null
     */
    private static function batchReads(string $writeSql, array $insertCols): ?array
    {
        $lower = strtolower($writeSql);
        $jt = strpos($lower, 'json_table(');
        if ($jt === false) {
            return null;
        }
        // The JSON_TABLE(…) call: its own parentheses at depth 0, skipping quoted paths.
        $end = -1;
        $depth = 0;
        $quoted = false;
        for ($i = $jt + strlen('json_table'), $n = strlen($writeSql); $i < $n && $end < 0; $i++) {
            $ch = $writeSql[$i];
            if ($quoted) {
                $quoted = $ch !== "'";
            } elseif ($ch === "'") {
                $quoted = true;
            } elseif ($ch === '(') {
                $depth++;
            } elseif ($ch === ')') {
                $depth--;
                if ($depth === 0) {
                    $end = $i;
                }
            }
        }
        if ($end < 0 || preg_match('/^\s+(?:AS\s+)?([A-Za-z0-9_]+)/i', substr($writeSql, $end + 1), $alias) !== 1) {
            return null;
        }
        $source = substr($writeSql, $jt, $end + 1 - $jt) . ' AS ' . $alias[1];
        $reads = [];
        if (str_starts_with($lower, 'update')) {
            if (preg_match('/\sON\s+(.*?)\s+SET\s/is', $writeSql, $on) === 1) {
                foreach (preg_split('/\s+AND\s+/i', $on[1]) ?: [] as $conj) {
                    if (preg_match('/^[A-Za-z0-9_]*\.?([A-Za-z0-9_]+)\s*=\s*(.+)$/s', trim($conj), $m) === 1) {
                        $reads[$m[1]] = trim($m[2]);
                    }
                }
            }
            return [$source, $reads];
        }
        $from = strpos($lower, ' from json_table(');
        if (preg_match('/\)\s*SELECT\s+/i', $writeSql, $sel, PREG_OFFSET_CAPTURE) === 1 && $from !== false && $from > $sel[0][1]) {
            $start = $sel[0][1] + strlen($sel[0][0]);
            $items = self::splitTopLevel(substr($writeSql, $start, $from - $start));
            if (count($items) === count($insertCols)) {
                $reads = array_combine($insertCols, $items);
            }
        }
        return [$source, $reads];
    }

    /**
     * Split a comma list on the commas at its own depth (outside parentheses and quotes); entries trimmed
     * (mysql-returning.ts `splitTopLevel`).
     *
     * @return list<string>
     */
    private static function splitTopLevel(string $list): array
    {
        $out = [];
        $depth = 0;
        $quoted = false;
        $start = 0;
        for ($i = 0, $n = strlen($list); $i < $n; $i++) {
            $ch = $list[$i];
            if ($quoted) {
                $quoted = $ch !== "'";
            } elseif ($ch === "'") {
                $quoted = true;
            } elseif ($ch === '(') {
                $depth++;
            } elseif ($ch === ')') {
                $depth--;
            } elseif ($ch === ',' && $depth === 0) {
                $out[] = trim(substr($list, $start, $i - $start));
                $start = $i + 1;
            }
        }
        $out[] = trim(substr($list, $start));
        return $out;
    }

    /**
     * How many rows a `VALUES (?, …), (?, …)` INSERT writes when EVERY value is a bare `?` (each tuple then
     * binds its `$ncols` params in column order, so row `r`'s column `c` is param `r * ncols + c`), else
     * null: a value that is an SQL expression (`NOW()`, a cast) moves every `?` after it, so no column's
     * param position is known (mysql-returning.ts `valuesRows`).
     */
    private static function valuesRows(string $writeSql, int $ncols): ?int
    {
        if (preg_match('/\)\s*VALUES\s*(\(\s*\?(?:\s*,\s*\?)*\s*\)(?:\s*,\s*\(\s*\?(?:\s*,\s*\?)*\s*\))*)\s*(?:ON\s+DUPLICATE\s+KEY\s+UPDATE\b|$)/i', $writeSql, $m) !== 1) {
            return null;
        }
        preg_match_all('/\([^)]*\)/', $m[1], $tuples);
        foreach ($tuples[0] as $t) {
            if (substr_count($t, '?') !== $ncols) {
                return null;
            }
        }
        return count($tuples[0]);
    }

    /** Split a comma list into trimmed, non-empty entries. @return list<string> */
    private static function splitTrim(string $s): array
    {
        $out = [];
        foreach (explode(',', $s) as $c) {
            $t = trim($c);
            if ($t !== '') {
                $out[] = $t;
            }
        }
        return $out;
    }

    /**
     * EVERY JOIN key column of an updateMany — the target-side column of each `AND`-joined conjunct of
     * `ON u.k1 = <v.k1> AND u.k2 = <v.k2> SET …` (json-batch.ts `mysqlUpdateManyJson`). A composite key
     * keyed on its first column alone names rows the write never touched. `null` ⇒ unparsable.
     *
     * @return list<string>|null
     */
    private static function updateBatchKeys(string $writeSql): ?array
    {
        if (preg_match('/\sON\s+(.*?)\s+SET\s/is', $writeSql, $m) !== 1) {
            return null;
        }
        $keys = [];
        foreach (preg_split('/\s+AND\s+/i', $m[1]) ?: [] as $conj) {
            if (preg_match('/^[A-Za-z0-9_]*\.?([A-Za-z0-9_]+)\s*=/', trim($conj), $km) !== 1) {
                return null;
            }
            $keys[] = $km[1];
        }
        return $keys;
    }

    /**
     * Derive the RETURNING recovery for `$sql`, or `null` when the statement declares no RETURNING
     * (a plain write / a SELECT — the caller runs it unchanged).
     *
     * Fail-closed: a RETURNING write whose key cannot be identified (an upsert with no conflict
     * hint, an INSERT whose declared PK column is not in its column list, an UPDATE/DELETE with no
     * WHERE) THROWS rather than silently returning no rows — returning `[]` for a write the caller
     * asked to describe is exactly the defect this class exists to remove.
     */
    public static function build(string $sql): ?MysqlReselect
    {
        $lower = strtolower($sql);
        $retPos = strrpos($lower, ' returning ');
        if ($retPos === false) {
            return null;
        }
        $hintRegion = substr($sql, $retPos);
        $cols = trim(self::stripPkHint(substr($sql, $retPos + strlen(' returning '))));
        $pkCols = [];
        $autoInc = '';
        if (preg_match('#/\*scp:pk=([^;*]*);ai=([^;*]*)#i', $hintRegion, $hm) === 1) {
            $pkCols = self::splitTrim($hm[1]);
            $autoInc = trim($hm[2]);
        }
        $conflict = [];
        if (preg_match('#;conflict=([^;*]*)#i', $hintRegion, $cfm) === 1) {
            $conflict = self::splitTrim($cfm[1]);
        }
        $writeSql = trim(self::stripPkHint(substr($sql, 0, $retPos)));
        // An insert-or-ignore is spelled `ON DUPLICATE KEY UPDATE c = c` — it reads like an upsert, but it
        // writes NOTHING on a conflict. It runs as the plain INSERT instead, so the conflict it skips is a
        // duplicate-key error rather than a no-op that reports like an insert (duplicateIsSkip).
        $odku = stripos($writeSql, ' on duplicate key update ');
        $duplicateIsSkip = preg_match('#;action=ignore[;*]#i', $hintRegion) === 1 && $odku !== false;
        if ($duplicateIsSkip) {
            $writeSql = trim(substr($writeSql, 0, (int) $odku));
        }
        $wl = strtolower($writeSql);

        if (preg_match('/\b(?:INSERT\s+(?:IGNORE\s+)?INTO|UPDATE|DELETE\s+FROM)\s+([A-Za-z0-9_."`]+)/i', $writeSql, $tm) !== 1) {
            throw new \RuntimeException("scp write(mysql): cannot parse the target table of '{$writeSql}'");
        }
        $table = $tm[1];
        // Order by the DECLARED pk so MySQL matches the pg/sqlite RETURNING order (§10 all-dialect parity).
        $orderBy = count($pkCols) > 0 ? ' ORDER BY ' . implode(', ', $pkCols) : '';
        $isBatch = str_contains($wl, 'json_table(');
        $insertCols = [];
        if (preg_match('/\bINSERT\s+(?:IGNORE\s+)?INTO\s+[A-Za-z0-9_."`]+\s*\(([^)]*)\)/i', $writeSql, $cm) === 1) {
            $insertCols = self::splitTrim($cm[1]);
        }
        $isInsert = str_starts_with($wl, 'insert');
        // Recover a BATCH write's rows by reading its key TUPLES back out of the SAME JSON payload it
        // bound — every key column, never the first alone (a composite key's first column names other
        // rows too) — through the write's OWN JSON_TABLE source and the write's OWN read expression of
        // each key (batchReads), so each key compares EXACTLY as the write compared or wrote it. Any other
        // read can compare differently: a key the write reads as a JSON value (v.k) or as a BIGINT,
        // re-read as the JSON_UNQUOTE string, is compared with a BIGINT column as DOUBLE, which past 2^53
        // matches the neighbouring keys too. A key with no read expression in the write fails closed.
        $jsonSelect = static function (array $keys, string $what, ?string $written) use ($cols, $table, $orderBy, $insertCols, $writeSql): MysqlReselect {
            $batch = self::batchReads($writeSql, $insertCols);
            if ($batch === null) {
                throw new \RuntimeException("scp write(mysql): cannot parse the JSON_TABLE source of '{$writeSql}'");
            }
            [$source, $readOf] = $batch;
            $reads = [];
            foreach ($keys as $k) {
                if (!array_key_exists($k, $readOf)) {
                    throw new \RuntimeException("scp write(mysql): {$what} column '{$k}' has no read expression in '{$writeSql}', so its rows cannot be matched the way it wrote them");
                }
                $reads[] = $readOf[$k];
            }
            return new MysqlReselect($writeSql, "SELECT {$cols} FROM {$table} WHERE (" . implode(', ', $keys) . ') IN (SELECT '
                . implode(', ', $reads) . " FROM {$source}){$orderBy}", [new ReselectBind('json')], $written);
        };
        // Recover a VALUES INSERT's rows by EVERY key column of EVERY row, each bound from its own param —
        // row r's column c (its INSERT column position) is param r * ncols + c (valuesRows). Keying a
        // multi-row INSERT by its first row alone would drop the rest.
        $keyedByInsertParams = static function (array $keys, string $what, ?string $written) use ($cols, $table, $orderBy, $insertCols, $writeSql): MysqlReselect {
            $positions = [];
            foreach ($keys as $k) {
                $idx = array_search($k, $insertCols, true);
                if ($idx === false) {
                    throw new \RuntimeException("scp write(mysql): {$what} column '{$k}' is not among the INSERT columns of '{$writeSql}'");
                }
                $positions[] = $idx;
            }
            $ncols = count($insertCols);
            $rows = self::valuesRows($writeSql, $ncols);
            if ($rows === null) {
                throw new \RuntimeException("scp write(mysql): the {$what} of '{$writeSql}' cannot be bound from its params — a VALUES value that is not a bare `?` moves the param of every column after it");
            }
            $binds = [];
            for ($r = 0; $r < $rows; $r++) {
                foreach ($positions as $c) {
                    $binds[] = new ReselectBind('param', $r * $ncols + $c);
                }
            }
            $where = $rows === 1
                ? implode(' AND ', array_map(static fn (string $k): string => "{$k} = ?", $keys))
                : '(' . implode(', ', $keys) . ') IN (' . implode(', ', array_fill(0, $rows, '(' . implode(', ', array_fill(0, count($keys), '?')) . ')')) . ')';
            return new MysqlReselect($writeSql, "SELECT {$cols} FROM {$table} WHERE {$where}{$orderBy}", $binds, $written);
        };
        // An insert-or-ignore is spelled `ON DUPLICATE KEY UPDATE c = c` on a single row — it reads like an
        // upsert, but it writes NOTHING on a conflict, so it is recovered as the INSERT it may have been.
        $upsert = str_contains($wl, 'on duplicate key update');
        if ($duplicateIsSkip && $isBatch) {
            throw new \RuntimeException("scp write(mysql): a batch insert-or-ignore…RETURNING is an INSERT IGNORE, not an ON DUPLICATE KEY UPDATE ('{$writeSql}')");
        }

        // upsert / upsertMany — by EVERY column of the CONFLICT key. MySQL does not report which row an
        // ON DUPLICATE KEY UPDATE touched, so the AUTO_INCREMENT range is wrong once a row was updated.
        if ($isInsert && $upsert) {
            if (count($conflict) === 0) {
                throw new \RuntimeException("scp write(mysql): an upsert…RETURNING needs its conflict key in the pk hint ('{$writeSql}')");
            }
            return $isBatch ? $jsonSelect($conflict, 'conflict key', null) : $keyedByInsertParams($conflict, 'conflict key', null);
        }

        // create / createMany / insert-or-ignore — by the AUTO_INCREMENT range [LAST_INSERT_ID, +affected),
        // or by the client-supplied PK values pulled from the INSERT params by column position (UUID /
        // composite). Recovered only when it wrote a row, and only as many rows as it wrote (writtenRowCount).
        if ($isInsert) {
            if ($autoInc !== '' && $pkCols === [$autoInc] && $isBatch) {
                // createMany (a bulk INSERT…SELECT): its ids start at LAST_INSERT_ID but need not be
                // consecutive, so the bare range would name other sessions' rows and miss our own. Every
                // id it allocated is ≥ LAST_INSERT_ID; the anchored read view hides other sessions'
                // rows; the count check fails the rest closed.
                return new MysqlReselect($writeSql, "SELECT {$cols} FROM {$table} WHERE {$autoInc} >= ?{$orderBy}", [new ReselectBind('lastId')], 'affected', false, "SELECT 1 FROM {$table} LIMIT 1");
            }
            if ($autoInc !== '' && $pkCols === [$autoInc]) {
                // A single-row / multi-VALUES INSERT reserves its ids up front, so they ARE consecutive.
                return new MysqlReselect($writeSql, "SELECT {$cols} FROM {$table} WHERE {$autoInc} >= ? AND {$autoInc} < ?{$orderBy}", [new ReselectBind('lastId'), new ReselectBind('highId')], 'affected', duplicateIsSkip: $duplicateIsSkip);
            }
            if (count($pkCols) === 0) {
                throw new \RuntimeException("scp write(mysql): an INSERT…RETURNING carries no pk hint, so its written rows cannot be identified ('{$writeSql}'). The producer must pass the model's declared primary key.");
            }
            // createMany with a CLIENT-supplied key: the statement binds ONE JSON payload, not one param
            // per key, so the key tuples are read back out of that SAME payload (as upsertMany does). A
            // batch `INSERT IGNORE` reads back pre-existing rows too, so its count check fails it closed.
            if ($isBatch) {
                return $jsonSelect($pkCols, 'PK', 'affected');
            }
            $keyed = $keyedByInsertParams($pkCols, 'PK', 'affected');
            return new MysqlReselect($keyed->writeSql, $keyed->selectSql, $keyed->binds, $keyed->written, duplicateIsSkip: $duplicateIsSkip);
        }

        // updateMany — by EVERY batch JOIN key column, re-selected from the SAME JSON payload the write bound.
        if (str_starts_with($wl, 'update') && $isBatch) {
            $keys = self::updateBatchKeys($writeSql);
            if ($keys === null) {
                throw new \RuntimeException("scp write(mysql): cannot parse the batch JOIN key of '{$writeSql}'");
            }
            return $jsonSelect($keys, 'JOIN key', null);
        }

        // update / delete — by the write's OWN WHERE predicate, bound from the write's own params. The
        // UPDATE re-selects AFTER the write (the rows carry their new values); the DELETE re-selects
        // BEFORE it, since afterwards there is nothing left to describe.
        $wherePos = strrpos($wl, ' where ');
        if ($wherePos === false) {
            throw new \RuntimeException("scp write(mysql): a write…RETURNING needs a WHERE to recover its rows ('{$writeSql}')");
        }
        $whereSql = trim(substr($writeSql, $wherePos + strlen(' where ')));
        $binds = [];
        for ($n = 0, $at = StaticBundle::nextPlaceholder($writeSql, 0); $at !== null; $n++, $at = StaticBundle::nextPlaceholder($writeSql, $at + 1)) {
            if ($at > $wherePos) {
                $binds[] = new ReselectBind('param', $n);
            }
        }
        // The DELETE: its pre-image is a LOCKING read — it reads the latest committed rows (not an older
        // snapshot) and holds them, so no other session can remove them first — and the DELETE must
        // remove exactly those rows: its affected count is checked against the pre-image ('affected').
        if (str_starts_with($wl, 'delete')) {
            return new MysqlReselect($writeSql, "SELECT {$cols} FROM {$table} WHERE {$whereSql}{$orderBy} FOR UPDATE", $binds, 'affected', true);
        }
        // The UPDATE: lock the rows its WHERE names and read their keys BEFORE the write, then recover the
        // written rows (carrying their new values) by those keys — never by the WHERE re-evaluated after it.
        if (count($pkCols) === 0) {
            throw new \RuntimeException("scp write(mysql): an UPDATE…RETURNING carries no pk hint, so the rows it writes cannot be keyed ('{$writeSql}'). The producer must pass the model's declared primary key.");
        }
        $keys = implode(', ', $pkCols);
        return new MysqlReselect(
            $writeSql,
            "SELECT {$cols} FROM {$table} WHERE ({$keys}) IN ",
            [],
            lockSql: "SELECT {$keys} FROM {$table} WHERE {$whereSql}{$orderBy} FOR UPDATE",
            lockBinds: $binds,
            keyCols: $pkCols,
        );
    }

    /**
     * An UPDATE's {@see MysqlReselect::$selectSql} completed for `$rows` locked keys (mysql-returning.ts
     * `keyedSelectSql`): one `(?, …)` tuple per row, ordered by the declared PK.
     */
    public static function keyedSelectSql(MysqlReselect $reselect, int $rows): string
    {
        $tuple = '(' . implode(', ', array_fill(0, count($reselect->keyCols), '?')) . ')';
        return $reselect->selectSql . '(' . implode(', ', array_fill(0, $rows, $tuple)) . ') ORDER BY ' . implode(', ', $reselect->keyCols);
    }

    /**
     * How many rows the write wrote, from its own result (mysql-returning.ts `writtenRowCount`); null ⇒
     * not countable. 'affected' — a plain INSERT / INSERT IGNORE never updates a row, so the affected count
     * IS the number inserted.
     */
    public static function writtenRowCount(?string $written, int $affected): ?int
    {
        return match ($written) {
            null => null,
            'affected' => $affected,
        };
    }

    /**
     * Fail closed when the recovered row count differs from the count the write wrote: the SELECT then
     * named rows the write did not write (or missed ones it did).
     *
     * @param  list<\stdClass> $rows
     * @return list<\stdClass>
     */
    public static function checkRecovered(array $rows, ?int $written, string $writeSql): array
    {
        if ($written !== null && count($rows) !== $written) {
            throw new \RuntimeException("scp write(mysql): the write wrote {$written} row(s) but its RETURNING recovery found " . count($rows) . " — refusing to return rows it cannot attribute to this write ('{$writeSql}')");
        }
        return $rows;
    }

    /**
     * Bind the recovering SELECT's `?`s against the write's params + the write's own result.
     *
     * @param  list<ReselectBind> $binds
     * @param  list<mixed>        $params
     * @return list<mixed>
     */
    public static function bind(array $binds, array $params, int $lastInsertId, int $affected): array
    {
        $at = static fn (int $i): mixed => array_key_exists($i, $params) ? $params[$i] : null;
        $out = [];
        foreach ($binds as $b) {
            $out[] = match ($b->kind) {
                'lastId' => $lastInsertId,
                // A write that wrote no row is never re-selected (writtenRowCount 0 ⇒ []), so affected ≥ 1.
                'highId' => $lastInsertId + $affected,
                'json' => $at(0),
                default => $at($b->index),
            };
        }
        return $out;
    }
}

/**
 * A `\PDO` for MySQL that emulates `… RETURNING`. A server-side prepare of a RETURNING statement fails at
 * `prepare()` time, so `prepare()` derives the recovery ({@see MysqlReturning::build}), server-prepares the
 * RETURNING-stripped write, and answers a {@see MysqlReturningStatement} that runs the two together. Any
 * other statement is PDO's own.
 */
final class MysqlLivePdo extends \PDO
{
    /**
     * The driver options every MySQL connection of this runtime opens with.
     *
     * @return array<int, bool>
     */
    public static function options(): array
    {
        return [
            // Native prepares, so an integer param binds as an integer: MySQL rejects a QUOTED `LIMIT '20'`.
            \PDO::ATTR_EMULATE_PREPARES => false,
            // An UPDATE reports the rows its WHERE matched, as PostgreSQL and SQLite do. PHP 8.4 names the option
            // Pdo\Mysql::ATTR_FOUND_ROWS; a class constant resolves only on the branch that runs.
            (\PHP_VERSION_ID >= 80400 ? \Pdo\Mysql::ATTR_FOUND_ROWS : \PDO::MYSQL_ATTR_FOUND_ROWS) => true,
        ];
    }

    #[\ReturnTypeWillChange]
    public function prepare(string $query, array $options = []): \PDOStatement|MysqlReturningStatement|false
    {
        $returning = MysqlReturning::build($query);
        return $returning === null
            ? parent::prepare($query, $options)
            : new MysqlReturningStatement($this, $returning, parent::prepare($returning->writeSql, $options));
    }
}

/**
 * A prepared MySQL write whose RETURNING rows are recovered: `execute()` runs the (RETURNING-stripped) write
 * and the recovering SELECT as the coordinated pair {@see MysqlReturning::build} describes — the SELECT first
 * for a DELETE (its pre-image IS the written row set), after the write otherwise. It has the part of
 * `\PDOStatement` the runtime uses, and is not one: a persistent `\PDO` takes no statement class of its own.
 */
final class MysqlReturningStatement
{
    /** @var list<list<mixed>> the written rows, in the order of the RETURNING columns */
    private array $rows = [];
    /** How many of {@see $rows} {@see fetch()} has answered. */
    private int $fetched = 0;
    /** The SELECT {@see $rows} came from: it names their columns. */
    private ?\PDOStatement $source = null;
    /** The recovering SELECT, prepared once: `$returning->selectSql` does not vary (#257). */
    private ?\PDOStatement $reselectStmt = null;

    public function __construct(
        private readonly MysqlLivePdo $pdo,
        private readonly MysqlReselect $returning,
        private readonly \PDOStatement $write,
    ) {
    }

    /** @param array<mixed>|null $params */
    public function execute(?array $params = null): bool
    {
        $bound = array_values($params ?? []);
        $this->closeCursor();
        $this->rows = $this->atomically(fn (): array => $this->returningSteps($bound));
        return true;
    }

    /** A failure is thrown by {@see execute()}, which reads every row. */
    public function errorCode(): string
    {
        return '00000';
    }

    /** The number of rows the write affected. */
    public function rowCount(): int
    {
        return $this->write->rowCount();
    }

    public function columnCount(): int
    {
        return $this->source === null ? 0 : $this->source->columnCount();
    }

    /** @return array<string, mixed>|false */
    public function getColumnMeta(int $column): array|false
    {
        return $this->source === null ? false : $this->source->getColumnMeta($column);
    }

    public function closeCursor(): bool
    {
        $this->rows = [];
        $this->fetched = 0;
        return true;
    }

    /** The next row (`FETCH_OBJ`, `FETCH_ASSOC` or `FETCH_NUM`), or `false` after the last. */
    public function fetch(int $mode = \PDO::FETCH_OBJ): mixed
    {
        return isset($this->rows[$this->fetched]) ? $this->shaped([$this->rows[$this->fetched++]], $mode)[0] : false;
    }

    /**
     * The rows not yet fetched (`FETCH_OBJ`, `FETCH_ASSOC` or `FETCH_NUM`).
     *
     * @return list<mixed>
     */
    public function fetchAll(int $mode = \PDO::FETCH_OBJ): array
    {
        $rows = array_slice($this->rows, $this->fetched);
        $this->closeCursor();
        return $this->shaped($rows, $mode);
    }

    /**
     * @param list<list<mixed>> $rows
     * @return list<mixed>
     */
    private function shaped(array $rows, int $mode): array
    {
        if ($mode === \PDO::FETCH_NUM || $rows === []) {
            return $rows;
        }
        $names = [];
        foreach ($rows[0] as $i => $_) {
            $names[] = $this->source->getColumnMeta($i)['name'];
        }
        return array_map(static fn (array $row): mixed => match ($mode) {
            \PDO::FETCH_ASSOC => array_combine($names, $row),
            \PDO::FETCH_OBJ => (object) array_combine($names, $row),
        }, $rows);
    }

    /**
     * Run the RETURNING emulation's steps as ONE unit: inside the connection's open transaction, or in
     * their own BEGIN … COMMIT (ROLLBACK when a step — the fail-closed recovery included — fails, so its
     * write does not survive). `inTransaction()` is the SERVER's answer for pdo_mysql (the
     * SERVER_STATUS_IN_TRANS flag), so a BEGIN issued through `exec()` counts too.
     *
     * @param  callable(): list<list<mixed>> $steps
     * @return list<list<mixed>>
     */
    private function atomically(callable $steps): array
    {
        if ($this->pdo->inTransaction()) {
            return $steps();
        }
        $this->pdo->beginTransaction();
        try {
            $rows = $steps();
        } catch (\Throwable $e) {
            try {
                $this->pdo->rollBack();
            } catch (\Throwable) {
                // $e is what the caller acts on; a rollback fails when the connection is already gone.
            }
            throw $e;
        }
        $this->pdo->commit();
        return $rows;
    }

    /**
     * One RETURNING emulation's steps on THIS connection (the caller makes them atomic).
     *
     * @param  list<mixed> $bound
     * @return list<list<mixed>>
     */
    private function returningSteps(array $bound): array
    {
        if ($this->returning->before) {
            // DELETE…RETURNING: the locked pre-image IS the written row set — capture it, THEN delete,
            // and the DELETE must have removed exactly those rows.
            $pre = $this->reselect($bound, 0, 0);
            $this->write->execute($bound);
            return MysqlReturning::checkRecovered($pre, MysqlReturning::writtenRowCount($this->returning->written, $this->write->rowCount()), $this->returning->writeSql);
        }
        if ($this->returning->lockSql !== '') {
            // UPDATE…RETURNING: recover the written rows by the keys locked BEFORE the write (never by
            // the WHERE re-evaluated after it).
            $lock = $this->pdo->prepare($this->returning->lockSql);
            $lock->execute(MysqlReturning::bind($this->returning->lockBinds, $bound, 0, 0));
            $keys = $lock->fetchAll(\PDO::FETCH_ASSOC);
            $this->write->execute($bound);
            if ($keys === []) {
                return [];
            }
            $keyValues = [];
            foreach ($keys as $key) {
                foreach ($this->returning->keyCols as $c) {
                    $keyValues[] = $key[$c];
                }
            }
            $sel = $this->source = $this->pdo->prepare(MysqlReturning::keyedSelectSql($this->returning, count($keys)));
            $sel->execute($keyValues);
            return MysqlReturning::checkRecovered($sel->fetchAll(\PDO::FETCH_NUM), count($keys), $this->returning->writeSql);
        }
        if ($this->returning->anchorSql !== '') {
            $this->pdo->query($this->returning->anchorSql)->fetchAll();
        }
        try {
            $this->write->execute($bound); // the RETURNING-stripped write
        } catch (\PDOException $e) {
            // An insert-or-ignore's duplicate key: the conflict it skips — it wrote nothing (only the
            // statement rolled back).
            if ($this->returning->duplicateIsSkip && ($e->errorInfo[1] ?? null) === MysqlReturning::ER_DUP_ENTRY) {
                return [];
            }
            throw $e;
        }
        $lastInsertId = (int) $this->pdo->lastInsertId();
        $affected = $this->write->rowCount();
        // A write that wrote no row (an INSERT IGNORE that hit a conflict) returns nothing.
        $written = MysqlReturning::writtenRowCount($this->returning->written, $affected);
        return $written === 0
            ? []
            : MysqlReturning::checkRecovered($this->reselect($bound, $lastInsertId, $affected), $written, $this->returning->writeSql);
    }

    /**
     * Run the recovering SELECT on THIS connection (so it sees the write's uncommitted rows).
     *
     * @param  list<mixed> $bound
     * @return list<list<mixed>>
     */
    private function reselect(array $bound, int $lastInsertId, int $affected): array
    {
        $sel = $this->source = $this->reselectStmt ??= $this->pdo->prepare($this->returning->selectSql);
        $sel->closeCursor(); // a reused statement must not re-execute with rows still pending
        $sel->execute(MysqlReturning::bind($this->returning->binds, $bound, $lastInsertId, $affected));
        return $sel->fetchAll(\PDO::FETCH_NUM);
    }
}
