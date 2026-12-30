<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\LiveDb;
use PHPUnit\Framework\TestCase;

use function LiteDbModel\Runtime\rawExecute;
use function LiteDbModel\Runtime\transaction;

/**
 * MySQL has no RETURNING: the `writeReturningSQL` leaf, given the keys the statement's maker planned (`LiveDb.php`
 * `MysqlReturning`), must return EXACTLY the primary keys of the rows the write wrote — the rows PG / SQLite native
 * RETURNING returns — and never a row another session wrote. Each write and its keys are what the TS compiler makes for
 * MySQL (src/scp/makesql/mysql-returning.ts), run through the leaf on a live server.
 *
 * Runs by default; LITEDBMODEL_SKIP_LIVE=1 skips it (the inverted gate of the other php live suites).
 */
final class MysqlReturningLiveTest extends TestCase
{
    private \PDO $db;
    private string $t;

    protected function setUp(): void
    {
        if (getenv('LITEDBMODEL_SKIP_LIVE') === '1') {
            $this->markTestSkipped('LITEDBMODEL_SKIP_LIVE=1 — live-DB RETURNING test skipped');
        }
        $this->db = self::mysql();
        $this->t = 'scp_myret_php_' . getmypid();
    }

    protected function tearDown(): void
    {
        if (isset($this->db)) {
            $this->db->exec("DROP TABLE IF EXISTS {$this->t}");
        }
    }

    private static function mysql(): \PDO
    {
        return LiveDb::mysql(
            getenv('TEST_MYSQL_HOST') ?: '127.0.0.1',
            (int) (getenv('TEST_MYSQL_PORT') ?: '3307'),
            getenv('TEST_MYSQL_USER') ?: 'testuser',
            getenv('TEST_MYSQL_PASSWORD') ?: 'testpass',
            getenv('TEST_MYSQL_DB') ?: 'testdb',
        );
    }

    private function table(string $ddl, string ...$seed): void
    {
        $this->db->exec("DROP TABLE IF EXISTS {$this->t}");
        $this->db->exec("CREATE TABLE {$this->t} {$ddl}");
        foreach ($seed as $s) {
            $this->db->exec($s);
        }
    }

    /**
     * The keys of a write: the fields a plan leaves out are those of none.
     *
     * @param array<string, mixed> $fields
     */
    private static function keys(array $fields): \stdClass
    {
        return (object) [...['idColumn' => '', 'before' => null, 'after' => null, 'anchorSql' => '', 'counted' => false, 'skipsDuplicate' => false, 'duplicates' => null], ...$fields];
    }

    /** @param list<mixed> $params */
    private static function read(string $sql, array $params, string $tail): \stdClass
    {
        return (object) ['sql' => $sql, 'params' => $params, 'tail' => $tail];
    }

    /**
     * The rows of the leaf, each value as text.
     *
     * @param list<\stdClass> $rows
     * @return list<array<string, ?string>>
     */
    private static function plain(array $rows): array
    {
        return array_map(static fn (object $r): array => array_map(static fn ($v) => $v === null ? null : (string) $v, (array) $r), $rows);
    }

    /**
     * The `writeReturningSQL` leaf on `$this->db`, inside the transaction the caller holds.
     *
     * @param list<mixed> $params
     * @return list<\stdClass>
     */
    private function leaf(string $sql, array $params, \stdClass $keys, ?\stdClass $opts = null): array
    {
        return Leaves::withTransport(Context::of($this->db), 'mysql', static fn (): array => Leaves::writeReturningSQL($sql, $params, $keys, 'T.write', '', 0, 0, $opts));
    }

    /**
     * The `writeReturningSQL` leaf on `$this->db`, in a transaction of its own; the rows, each value as text.
     *
     * @param list<mixed> $params
     * @return list<array<string, ?string>>
     */
    private function write(string $sql, array $params, \stdClass $keys, ?\stdClass $opts = null): array
    {
        return self::plain($this->inTransaction(fn (): array => $this->leaf($sql, $params, $keys, $opts)));
    }

    /**
     * @template T
     * @param callable(): T $body
     * @return T
     */
    private function inTransaction(callable $body): mixed
    {
        return transaction(Context::of($this->db), $body, null, 'mysql');
    }

    /** @return list<string> */
    private function column(string $sql): array
    {
        return array_map('strval', $this->db->query($sql)->fetchAll(\PDO::FETCH_COLUMN));
    }

    /**
     * The WHERE of this DELETE counts, in a variable of the session, the rows it is asked about: the read before the
     * DELETE names one row and the DELETE deletes all three. The call fails, and no row is gone.
     */
    // @verifies RAW-2-1, FR-009-06
    public function testADeleteReturningOfAnotherNumberOfRowsThanReadFails_mysql(): void
    {
        $t = $this->t;
        $this->table('(id INT PRIMARY KEY)', "INSERT INTO {$t} (id) VALUES (1), (2), (3)");
        try {
            rawExecute(Context::of($this->db), "DELETE FROM {$t} WHERE (@seen := COALESCE(@seen, 0) + 1) > 2 RETURNING id", []);
            self::fail('the number deleted differs from the number read');
        } catch (\RuntimeException $e) {
            self::assertStringContainsString('the write wrote 3 row(s), and 1 key(s) were read', $e->getMessage());
        }
        self::assertSame(['1', '2', '3'], $this->column("SELECT id FROM {$t} ORDER BY id"));
    }

    /** #358 — a composite key is matched on EVERY column, never the first alone. */
    // @verifies CRUD-4, CRUD-4-1
    public function testCompositeKeyMatchesEveryColumn(): void
    {
        $t = $this->t;
        $ddl = '(id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(64) NOT NULL, tenant_id INT NOT NULL, name VARCHAR(64), UNIQUE KEY uq (email, tenant_id))';
        $victim = "INSERT INTO {$t} (email, tenant_id, name) VALUES ('a@x', 2, 'victim')";
        $set = 'ON DUPLICATE KEY UPDATE email = VALUES(email), name = VALUES(name), tenant_id = VALUES(tenant_id)';

        // An upsert by its conflict key: the row of that key, never the other tenant's.
        $this->table($ddl, $victim);
        $byConflict = self::keys(['after' => self::read("SELECT id FROM {$t} WHERE email = ? AND tenant_id = ?", ['a@x', 1], ' ORDER BY id')]);
        self::assertSame([['id' => '2']], $this->write("INSERT INTO {$t} (email, name, tenant_id) VALUES (?, ?, ?) {$set}", ['a@x', 'mine', 1], $byConflict), 'upsert');

        // An upsert of a list: every record's key tuple, never the first record's alone.
        $this->table($ddl, $victim);
        $records = [['email' => 'a@x', 'name' => 'mine', 'tenant_id' => 1], ['email' => 'b@x', 'name' => 'mine', 'tenant_id' => 1]];
        $upsertMany = "INSERT INTO {$t} (email, name, tenant_id) SELECT JSON_UNQUOTE(jt.email), JSON_UNQUOTE(jt.name), jt.tenant_id FROM JSON_TABLE(?, '\$[*]' COLUMNS(email JSON PATH '\$.email', name JSON PATH '\$.name', tenant_id DECIMAL(65,30) PATH '\$.tenant_id')) jt {$set}";
        $byRecords = self::keys(['after' => self::read("SELECT id FROM {$t} WHERE (email, tenant_id) IN (SELECT JSON_UNQUOTE(v.email), v.tenant_id FROM JSON_TABLE(?, '\$[*]' COLUMNS(email JSON PATH '\$.email', tenant_id DECIMAL(65,30) PATH '\$.tenant_id')) AS v)", [$records], ' ORDER BY id')]);
        self::assertSame([['id' => '2'], ['id' => '3']], $this->write($upsertMany, [$records], $byRecords), 'upsertMany');

        // ON u.id = … AND u.tenant_id = …: the victim shares the FIRST key column (id) only.
        $this->table('(tenant_id INT NOT NULL, id INT NOT NULL, name VARCHAR(64), PRIMARY KEY (tenant_id, id))', "INSERT INTO {$t} (tenant_id, id, name) VALUES (2, 7, 'victim')");
        $join = "{$t} AS u JOIN JSON_TABLE(?, '\$[*]' COLUMNS(id DECIMAL(65,30) PATH '\$.id', tenant_id DECIMAL(65,30) PATH '\$.tenant_id'%s)) AS v ON u.id = v.id AND u.tenant_id = v.tenant_id";
        $hijack = [['id' => 7, 'tenant_id' => 1, 'name' => 'hijack']];
        $joined = self::keys(['before' => self::read('SELECT DISTINCT u.tenant_id, u.id FROM ' . sprintf($join, ''), [$hijack], ' ORDER BY u.tenant_id, u.id FOR UPDATE OF u')]);
        self::assertSame([], $this->write('UPDATE ' . sprintf($join, ", name JSON PATH '\$.name'") . ' SET u.name = JSON_UNQUOTE(v.name)', [$hijack], $joined), 'updateMany');
        self::assertSame(['victim'], $this->column("SELECT name FROM {$t}"));
    }

    /** #359 — an insert-or-ignore returns only the row it inserted, never the conflicting row. */
    // @verifies CRUD-5-01, CRUD-5-1, CRUD-4
    public function testInsertIgnoreReturnsOnlyTheInsertedRow(): void
    {
        $t = $this->t;
        // AUTO_INCREMENT key: the insert id of the row it inserted; a duplicate key is no row.
        $this->table('(id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(64) NOT NULL, name VARCHAR(64), UNIQUE KEY uq (email))', "INSERT INTO {$t} (email, name) VALUES ('a@x', 'victim')");
        $ignoreAutoInc = "INSERT INTO {$t} (email, name) VALUES (?, ?)";
        $insertId = self::keys(['idColumn' => 'id', 'skipsDuplicate' => true]);
        self::assertSame([], $this->write($ignoreAutoInc, ['a@x', 'mine'], $insertId), 'autoinc conflict');
        $got = $this->write($ignoreAutoInc, ['b@x', 'mine'], $insertId);
        self::assertSame(array_map(static fn (string $id): array => ['id' => $id], $this->column("SELECT id FROM {$t} WHERE email = 'b@x'")), $got, 'autoinc insert');

        // Client-supplied key: the call has it, and the leaf answers that a row was written (a row of no column).
        // Decided by the duplicate-key error, never by the affected count — so the same on a connection with
        // CLIENT_FOUND_ROWS (a no-op conflict and an insert both report 1).
        $clientDdl = '(code VARCHAR(16) PRIMARY KEY, owner VARCHAR(64))';
        $victim = "INSERT INTO {$t} (code, owner) VALUES ('X1', 'victim')";
        $ignoreClient = "INSERT INTO {$t} (code, owner) VALUES (?, ?)";
        $skipped = self::keys(['skipsDuplicate' => true]);
        $uniqueDdl = '(id VARCHAR(36) PRIMARY KEY, email VARCHAR(64) NOT NULL, owner VARCHAR(64), UNIQUE KEY uq (email))';
        $uniqueVictim = "INSERT INTO {$t} (id, email, owner) VALUES ('u-1', 'a@x', 'victim')";
        $ignoreUnique = "INSERT INTO {$t} (email, id, owner) VALUES (?, ?, ?)";
        $default = $this->db;
        foreach (['default' => $default] as $name => $conn) {
            $this->db = $conn;
            $this->table($clientDdl, $victim);
            self::assertSame([[]], $this->write($ignoreClient, ['X2', 'mine'], $skipped), "{$name}: client insert");
            self::assertSame([], $this->write($ignoreClient, ['X1', 'mine'], $skipped), "{$name}: client conflict");
            // A conflict on another unique key — the conflict key taken, or the PK taken — returns nothing.
            $this->table($uniqueDdl, $uniqueVictim);
            self::assertSame([], $this->write($ignoreUnique, ['a@x', 'u-2', 'mine'], $skipped), "{$name}: conflict key taken");
            self::assertSame([], $this->write($ignoreUnique, ['b@x', 'u-1', 'mine'], $skipped), "{$name}: PK taken");
            self::assertSame([[]], $this->write($ignoreUnique, ['b@x', 'u-3', 'mine'], $skipped), "{$name}: unique insert");
            self::assertSame(['u-1', 'u-3'], $this->column("SELECT id FROM {$t} ORDER BY id"), "{$name}: the rows");
        }
        $this->db = $default;

        // READ COMMITTED: another session inserts the same key while ours is in flight — its row is never
        // returned. A BEFORE INSERT trigger parks OUR insert (owner 'mine') on a row another session
        // holds, so the other session's insert of the same key lands exactly between a lock and the write.
        $this->insertIgnoreRace($clientDdl, $ignoreClient, $skipped);
    }

    /**
     * Run the insert-or-ignore `$ignore` (code, owner) for key K1 under READ COMMITTED while another
     * session (a forked process — PHP has no threads) inserts K1 — ours parked by a trigger until that
     * other row is committed — and check that the other session's row is never returned as ours.
     */
    private function insertIgnoreRace(string $ddl, string $ignore, \stdClass $keys): void
    {
        $t = $this->t;
        $gate = "{$t}_gate";
        $this->table($ddl);
        $this->db->exec("DROP TABLE IF EXISTS {$gate}");
        $this->db->exec("CREATE TABLE {$gate} (id INT PRIMARY KEY)");
        $this->db->exec("INSERT INTO {$gate} (id) VALUES (1)");
        $this->db->exec("CREATE TRIGGER {$t}_park BEFORE INSERT ON {$t} FOR EACH ROW BEGIN "
            . "IF NEW.owner = 'mine' THEN SELECT id INTO @scp_park FROM {$gate} WHERE id = 1 FOR UPDATE; END IF; END");
        [$parentEnd, $childEnd] = stream_socket_pair(STREAM_PF_UNIX, STREAM_SOCK_STREAM, STREAM_IPPROTO_IP);
        $pid = pcntl_fork();
        if ($pid === 0) {
            fclose($parentEnd);
            $other = self::mysql();
            $other->exec('BEGIN');
            $other->query("SELECT id FROM {$gate} WHERE id = 1 FOR UPDATE")->fetchAll();
            fwrite($childEnd, "locked\n");
            for ($i = 0; $i < 200; $i++) {
                $st = $other->prepare('SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE INFO LIKE ?');
                $st->execute(['SELECT id INTO @scp_park %']);
                if ((int) $st->fetchColumn() > 0) {
                    usleep(300_000); // ours: parked in its trigger, before its row
                    break;
                }
                usleep(20_000);
            }
            $other->exec("INSERT INTO {$t} (code, owner) VALUES ('K1', 'victim')");
            $other->exec('COMMIT');
            // Die without destructors: the inherited copy of the parent's connection must not be closed.
            posix_kill(posix_getpid(), SIGKILL);
        }
        fclose($childEnd);
        self::assertSame("locked\n", fgets($parentEnd));
        $this->db->exec('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED');
        try {
            $got = $this->write($ignore, ['K1', 'mine'], $keys);
        } finally {
            pcntl_waitpid($pid, $status);
            $this->db->exec('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
            $this->db->exec("DROP TABLE IF EXISTS {$gate}");
        }
        self::assertSame([], $got, 'READ COMMITTED race');
        self::assertSame(['victim'], $this->column("SELECT owner FROM {$t}"));
    }

    /** #360 — a bulk INSERT…RETURNING returns its own rows, not the ids another session took between them. */
    // @verifies CRUD-4
    public function testBulkAutoIncReturnsOnlyItsOwnRows(): void
    {
        $t = $this->t;
        $createMany = "INSERT INTO {$t} (tenant_id, uk) SELECT jt.tenant_id, JSON_UNQUOTE(jt.uk) FROM JSON_TABLE(?, '\$[*]' COLUMNS(tenant_id DECIMAL(65,30) PATH '\$.tenant_id', uk JSON PATH '\$.uk')) jt";
        $fromInsertId = self::keys(['after' => self::read("SELECT id FROM {$t} WHERE id >= ?", [], ' ORDER BY id'), 'anchorSql' => "SELECT 1 FROM {$t} LIMIT 1", 'counted' => true]);
        $records = array_map(static fn (string $uk): array => ['tenant_id' => 1, 'uk' => $uk], ['k1', 'k2', 'k3', 'k4']);
        $mine = fn (): array => array_map(static fn (string $id): array => ['id' => $id], $this->column("SELECT id FROM {$t} WHERE tenant_id = 1 ORDER BY id"));

        // A bounded two-connection schedule (PHP has no threads, so the other session is a forked
        // process): it holds a gap lock the bulk insert must wait on, inserts its own row (taking the
        // next id) while the bulk insert is blocked mid-way, and commits.
        $this->table('(id INT AUTO_INCREMENT PRIMARY KEY, uk VARCHAR(32) NOT NULL, tenant_id INT NOT NULL, UNIQUE KEY uq (uk))', "INSERT INTO {$t} (uk, tenant_id) VALUES ('seed', 0)");
        [$parentEnd, $childEnd] = stream_socket_pair(STREAM_PF_UNIX, STREAM_SOCK_STREAM, STREAM_IPPROTO_IP);
        $pid = pcntl_fork();
        if ($pid === 0) {
            fclose($parentEnd);
            $other = self::mysql();
            $other->exec('BEGIN');
            $other->query("SELECT id FROM {$t} WHERE uk = 'k3' FOR UPDATE")->fetchAll();
            fwrite($childEnd, "locked\n");
            for ($i = 0; $i < 200; $i++) {
                $st = $other->prepare('SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE INFO LIKE ?');
                $st->execute(["INSERT INTO {$t} %"]);
                if ((int) $st->fetchColumn() > 0) {
                    usleep(300_000); // past the id allocation and waiting on the lock
                    break;
                }
                usleep(20_000);
            }
            $other->exec("INSERT INTO {$t} (uk, tenant_id) VALUES ('zz', 2)");
            $other->exec('COMMIT');
            // Die without destructors: the inherited copy of the parent's connection must not be closed.
            posix_kill(posix_getpid(), SIGKILL);
        }
        fclose($childEnd);
        self::assertSame("locked\n", fgets($parentEnd));
        try {
            $got = $this->write($createMany, [$records], $fromInsertId);
        } finally {
            pcntl_waitpid($pid, $status);
        }
        self::assertCount(4, $got);
        self::assertSame($mine(), $got, 'interleaved createMany');
        self::assertSame(['seed', 'k1', 'zz', 'k2', 'k3', 'k4'], $this->column("SELECT uk FROM {$t} ORDER BY id"), 'the foreign row landed between the bulk insert\'s ids');

        // A non-concurrent createMany keeps returning exactly its rows.
        $this->table('(id INT AUTO_INCREMENT PRIMARY KEY, uk VARCHAR(32) NOT NULL, tenant_id INT NOT NULL)');
        $got = $this->write($createMany, [$records], $fromInsertId);
        self::assertSame($mine(), $got, 'plain createMany');
        self::assertCount(4, $got);
    }

    /** #361 — an UPDATE…RETURNING returns the rows it updated, keyed before the write. */
    // @verifies CRUD-4, CRUD-4-1
    public function testUpdateReturnsTheRowsItUpdated(): void
    {
        $t = $this->t;
        $this->table('(id INT PRIMARY KEY, state VARCHAR(16) NOT NULL)', "INSERT INTO {$t} (id, state) VALUES (1, 'open'), (2, 'open'), (3, 'done')");
        // A state transition: the SET changes the WHERE column, so the WHERE no longer matches afterwards.
        $locked = self::keys(['before' => self::read("SELECT id FROM {$t} WHERE state = ?", ['open'], ' ORDER BY id FOR UPDATE')]);
        self::assertSame([['id' => '1'], ['id' => '2']], $this->write("UPDATE {$t} SET state = ? WHERE state = ?", ['claimed', 'open'], $locked), 'state transition');
        self::assertSame(['claimed', 'claimed', 'done'], $this->column("SELECT state FROM {$t} ORDER BY id"));
    }

    // @verifies CRUD-4-1, CRUD-3-01
    /**
     * An UPDATE that writes a row's own values returns the row it matched: it is read before the write, so whether the
     * connection counts matched or changed rows makes no difference. The connection counts the rows it matched.
     */
    public function testAnUpdateOfTheSameValuesReturnsTheRowsItMatched(): void
    {
        $t = $this->t;
        $this->table('(id INT PRIMARY KEY, name VARCHAR(16))', "INSERT INTO {$t} (id, name) VALUES (1, 'same'), (2, 'other')");
        $sql = "UPDATE {$t} SET name = ? WHERE id = ?";
        $locked = self::keys(['before' => self::read("SELECT id FROM {$t} WHERE id = ?", [1], ' ORDER BY id FOR UPDATE')]);
        self::assertSame([['id' => '1']], $this->write($sql, ['same', 1], $locked));
        $ctx = Context::of($this->db);
        self::assertSame(1, Leaves::withTransport($ctx, 'mysql', static fn (): int => transaction($ctx, static fn (): int => Leaves::writeSQL($sql, ['same', 1], 'T.update'), null, 'mysql')));
    }

    /** A write reads nothing where the key is known, and once where it is not. */
    // @verifies CRUD-4-1, CRUD-3-01
    public function testAKeyOnlyReturningReadsNothingBack(): void
    {
        $t = $this->t;
        $this->table('(id BIGINT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(16) NOT NULL) AUTO_INCREMENT = 9007199254740993');
        $first = 9007199254740993;
        $selects = fn (): int => (int) $this->db->query("SHOW SESSION STATUS LIKE 'Com_select'")->fetchAll(\PDO::FETCH_ASSOC)[0]['Value'];
        $names = [['name' => 'b'], ['name' => 'c']];
        $locked = static fn (string $where, array $params): \stdClass => self::keys(['before' => self::read("SELECT id FROM {$t} WHERE {$where}", $params, ' ORDER BY id FOR UPDATE')]);
        $this->inTransaction(function () use ($t, $first, $selects, $names, $locked): void {
            foreach ([
                ['create', "INSERT INTO {$t} (name) VALUES (?)", ['a'], self::keys(['idColumn' => 'id']), [['id' => $first]], 0],
                ['createMany', "INSERT INTO {$t} (name) SELECT JSON_UNQUOTE(jt.name) FROM JSON_TABLE(?, '\$[*]' COLUMNS(name JSON PATH '\$.name')) jt", [$names],
                    self::keys(['after' => self::read("SELECT id FROM {$t} WHERE id >= ?", [], ' ORDER BY id'), 'anchorSql' => "SELECT 1 FROM {$t} LIMIT 1", 'counted' => true]),
                    [['id' => $first + 1], ['id' => $first + 2]], 2],
                ['update', "UPDATE {$t} SET name = ? WHERE name = ?", ['z', 'a'], $locked('name = ?', ['a']), [['id' => $first]], 1],
                ['update of no row', "UPDATE {$t} SET name = ? WHERE name = ?", ['z', 'none'], $locked('name = ?', ['none']), [], 1],
                ['delete', "DELETE FROM {$t} WHERE id = ?", [$first + 1], self::keys(['before' => self::read("SELECT id FROM {$t} WHERE id = ?", [$first + 1], ' ORDER BY id FOR UPDATE'), 'counted' => true]), [['id' => $first + 1]], 1],
            ] as [$what, $sql, $params, $keys, $want, $count]) {
                $before = $selects();
                self::assertEquals($want, array_map(static fn (object $r): array => (array) $r, $this->leaf($sql, $params, $keys)), $what);
                self::assertSame($count, $selects() - $before, $what);
            }
        });
        self::assertSame([(string) $first, (string) ($first + 2)], $this->column("SELECT id FROM {$t} ORDER BY id"));
    }

    // @verifies CRUD-4-1
    /**
     * The insert id is the id the row was saved with, whether the call gave the AUTO_INCREMENT column a value, NULL, 0, or
     * nothing; it is a PHP int.
     */
    public function testTheInsertIdIsTheSavedId(): void
    {
        $t = $this->t;
        $this->table('(id BIGINT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(16) NOT NULL)');
        $insertId = self::keys(['idColumn' => 'id']);
        foreach ([
            'a value' => ["INSERT INTO {$t} (id, name) VALUES (?, ?)", [50, 'a value']],
            'NULL' => ["INSERT INTO {$t} (id, name) VALUES (?, ?)", [null, 'NULL']],
            'zero' => ["INSERT INTO {$t} (id, name) VALUES (?, ?)", [0, 'zero']],
            'nothing' => ["INSERT INTO {$t} (name) VALUES (?)", ['nothing']],
        ] as $what => [$sql, $params]) {
            $rows = $this->inTransaction(fn (): array => $this->leaf($sql, $params, $insertId));
            self::assertCount(1, $rows, $what);
            self::assertIsInt($rows[0]->id, $what);
            $st = $this->db->prepare("SELECT id FROM {$t} WHERE name = ?");
            $st->execute([$what]);
            self::assertSame((int) $st->fetchColumn(), $rows[0]->id, $what);
        }
        self::assertSame(['50', '51', '52', '53'], $this->column("SELECT id FROM {$t} ORDER BY id"));
    }

    // @verifies CRUD-4-1
    /** A create that gives a signed BIGINT AUTO_INCREMENT key a negative value returns that value: the insert id is a signed 64-bit integer. */
    public function testANegativeInsertIdIsTheSavedId(): void
    {
        $t = $this->t;
        $this->table('(id BIGINT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(16) NOT NULL)');
        $rows = $this->inTransaction(fn (): array => $this->leaf("INSERT INTO {$t} (id, name) VALUES (?, ?)", [-5, 'negative'], self::keys(['idColumn' => 'id'])));
        self::assertSame([-5], array_map(static fn (\stdClass $row): mixed => $row->id, $rows));
        self::assertSame(['-5'], $this->column("SELECT id FROM {$t}"));
    }

    /** #362 — a DELETE…RETURNING returns only the rows it deleted. */
    // @verifies CRUD-4, CRUD-3-01
    public function testDeleteReturnsOnlyTheRowsItDeleted(): void
    {
        $t = $this->t;
        $delete = "DELETE FROM {$t} WHERE id = ?";
        $pre = static fn (int $id): \stdClass => self::keys(['before' => self::read("SELECT id FROM {$t} WHERE id = ?", [$id], ' ORDER BY id FOR UPDATE'), 'counted' => true]);
        $this->table('(id INT PRIMARY KEY, state VARCHAR(16) NOT NULL)', "INSERT INTO {$t} (id, state) VALUES (8, 'open'), (5, 'open')");
        // Another session deletes the row after OUR snapshot: a plain pre-image still sees it.
        $got = $this->inTransaction(function () use ($t, $delete, $pre): array {
            $this->db->query("SELECT id FROM {$t}")->fetchAll();
            self::mysql()->exec("DELETE FROM {$t} WHERE id = 8");
            return $this->leaf($delete, [8], $pre(8));
        });
        self::assertSame([], $got, 'deleted after our snapshot');
        // A row it did delete is returned.
        self::assertSame([['id' => '5']], $this->write($delete, [5], $pre(5)), 'own delete');
        self::assertSame([], $this->column("SELECT id FROM {$t}"));
    }

    /**
     * The application's own `DELETE … RETURNING` gives the rows it deleted. Outside a transaction its read and its DELETE
     * are one transaction: another session that writes one of the rows in between waits for it, so the rows returned are
     * the rows deleted. Inside a transaction it joins it. Another RETURNING goes to MySQL as it is written.
     */
    // @verifies RAW-2-1
    public function testADeleteReturningOfTheApplicationGivesTheRowsItDeleted(): void
    {
        $t = $this->t;
        $gate = "{$t}_gate";
        $this->table('(id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(16) NOT NULL, tenant INT NOT NULL)', "INSERT INTO {$t} (email, tenant) VALUES ('a', 1), ('b', 1), ('c', 2)");
        $this->db->exec("DROP TABLE IF EXISTS {$gate}");
        $this->db->exec("CREATE TABLE {$gate} (id INT PRIMARY KEY)");
        $this->db->exec("INSERT INTO {$gate} (id) VALUES (1)");
        // OUR DELETE parks on a row another session holds, at its first row, after its read.
        $this->db->exec("CREATE TRIGGER {$t}_park BEFORE DELETE ON {$t} FOR EACH ROW BEGIN SELECT id INTO @scp_park FROM {$gate} WHERE id = 1 FOR UPDATE; END");
        [$parentEnd, $holderEnd] = stream_socket_pair(STREAM_PF_UNIX, STREAM_SOCK_STREAM, STREAM_IPPROTO_IP);
        [$heldEnd, $writerEnd] = stream_socket_pair(STREAM_PF_UNIX, STREAM_SOCK_STREAM, STREAM_IPPROTO_IP);
        [$countEnd, $writtenEnd] = stream_socket_pair(STREAM_PF_UNIX, STREAM_SOCK_STREAM, STREAM_IPPROTO_IP);
        $holder = pcntl_fork();
        if ($holder === 0) {
            try {
                $other = self::mysql();
                $other->exec('BEGIN');
                $other->query("SELECT id FROM {$gate} WHERE id = 1 FOR UPDATE")->fetchAll();
                fwrite($holderEnd, "locked\n");
                fgets($heldEnd); // the writer is about to write
                usleep(300_000); // its UPDATE: waiting, or done
                $other->exec('COMMIT');
            } finally {
                // Die without destructors: the inherited copy of the parent's connection must not be closed.
                posix_kill(posix_getpid(), SIGKILL);
            }
        }
        $writer = pcntl_fork();
        if ($writer === 0) {
            $other = self::mysql();
            for ($i = 0; $i < 200; $i++) {
                $st = $other->prepare('SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE INFO LIKE ?');
                $st->execute(['SELECT id INTO @scp_park %']);
                if ((int) $st->fetchColumn() > 0) {
                    break;
                }
                usleep(20_000);
            }
            fwrite($writerEnd, "writing\n");
            // Row b, by its primary key: no other row is locked.
            try {
                fwrite($writtenEnd, $other->exec("UPDATE {$t} SET tenant = 9 WHERE id = 2") . "\n");
            } finally {
                posix_kill(posix_getpid(), SIGKILL);
            }
        }
        self::assertSame("locked\n", fgets($parentEnd));
        $ctx = Context::of($this->db);
        try {
            $deleted = rawExecute($ctx, "DELETE FROM {$t} WHERE tenant = ? RETURNING email, tenant", [1])->rows;
        } finally {
            pcntl_waitpid($holder, $status);
            pcntl_waitpid($writer, $status);
            $this->db->exec("DROP TRIGGER IF EXISTS {$t}_park");
            $this->db->exec("DROP TABLE IF EXISTS {$gate}");
        }
        self::assertSame([['email' => 'a', 'tenant' => '1'], ['email' => 'b', 'tenant' => '1']], self::plain($deleted));
        self::assertSame("0\n", fgets($countEnd), 'the other session wrote the row after it was deleted');
        self::assertSame(['c'], $this->column("SELECT email FROM {$t}"));

        // Inside a transaction: it joins it, and is rolled back with it.
        $this->db->beginTransaction();
        self::assertSame([['email' => 'c']], self::plain(rawExecute($ctx, "DELETE FROM {$t} WHERE tenant = ? RETURNING email", [2])->rows));
        $this->db->rollBack();
        self::assertSame(['c'], $this->column("SELECT email FROM {$t}"));

        try {
            rawExecute($ctx, "INSERT INTO {$t} (email, tenant) VALUES (?, ?) RETURNING id", ['x', 1]);
            self::fail('MySQL has no INSERT … RETURNING');
        } catch (\RuntimeException $e) {
            self::assertStringContainsString('SQL syntax', $e->getMessage());
        }
    }

    /**
     * #379 — a batch RETURNING compares its keys the way the write did: through the JSON_TABLE declaration of the
     * column's type (`k DECIMAL(65,30) PATH`). Read as the JSON_UNQUOTE string, a BIGINT key compares as DOUBLE, and past
     * 2^53 every neighbouring key in the same double matches. Each key column is UNINDEXED, so the read scans (an index
     * lookup would compare exactly and hide it).
     */
    // @verifies CRUD-4
    public function testBatchReturningComparesBigintKeysAsTheWriteDid(): void
    {
        $t = $this->t;
        // Our two keys 2^60+1 / 2^60+14, among 38 other-tenant rows whose keys round to the same doubles.
        $seed = function (string $ddl, bool $ours, callable $key) use ($t): void {
            $rows = [];
            for ($i = 1; $i <= 40; $i++) {
                $mine = $i === 1 || $i === 14;
                if ($mine && !$ours) {
                    continue;
                }
                $tenant = $mine ? 1 : 2;
                $rows[] = "INSERT INTO {$t} (k, tenant_id, name) VALUES ({$key($i)}, {$tenant}, 'theirs')";
            }
            $this->table($ddl, ...$rows);
        };
        $failures = [];
        $count = function (string $what, string $sql, array $records, \stdClass $keys) use (&$failures): void {
            try {
                $got = count($this->write($sql, [$records], $keys));
                if ($got !== 2) {
                    $failures[] = "{$what}: RETURNING returned {$got} rows, want the 2 it wrote";
                }
            } catch (\RuntimeException $e) {
                $failures[] = "{$what}: " . $e->getMessage();
            }
        };
        $join = static fn (string $kType, string $kRead, string $more): string => "{$t} AS u JOIN JSON_TABLE(?, '\$[*]' COLUMNS(k {$kType} PATH '\$.k'{$more})) AS v ON u.k = {$kRead}";
        $updateMany = static fn (string $kType, string $kRead): array => [
            'UPDATE ' . $join($kType, $kRead, ", name JSON PATH '\$.name'") . ' SET u.name = JSON_UNQUOTE(v.name)',
            self::keys(['before' => self::read('SELECT DISTINCT u.id FROM ' . $join($kType, $kRead, ''), [], ' ORDER BY u.id FOR UPDATE OF u')]),
        ];
        $upsertMany = static fn (string $kType, string $kRead, string $kWrite): array => [
            "INSERT INTO {$t} (k, name, tenant_id) SELECT {$kWrite}, JSON_UNQUOTE(jt.name), jt.tenant_id FROM JSON_TABLE(?, '\$[*]' COLUMNS(k {$kType} PATH '\$.k', name JSON PATH '\$.name', tenant_id DECIMAL(65,30) PATH '\$.tenant_id')) jt ON DUPLICATE KEY UPDATE k = VALUES(k), name = VALUES(name), tenant_id = VALUES(tenant_id)",
            self::keys(['after' => self::read("SELECT id FROM {$t} WHERE (k) IN (SELECT {$kRead} FROM JSON_TABLE(?, '\$[*]' COLUMNS(k {$kType} PATH '\$.k')) AS v)", [], ' ORDER BY id')]),
        ];
        // The keys read the call's own records.
        $withRecords = static function (array $write, array $records): array {
            [$sql, $keys] = $write;
            foreach (['before', 'after'] as $read) {
                if ($keys->{$read} !== null) {
                    $keys->{$read}->params = [$records];
                }
            }
            return [$sql, $records, $keys];
        };

        $bigint = static fn (int $i): string => "1152921504606846976 + {$i}";
        $records = [['k' => 1152921504606846977, 'name' => 'mine', 'tenant_id' => 1], ['k' => 1152921504606846990, 'name' => 'mine', 'tenant_id' => 1]];
        $bigintDdl = '(id INT AUTO_INCREMENT PRIMARY KEY, k BIGINT NOT NULL, tenant_id INT NOT NULL, name VARCHAR(64))';
        $seed($bigintDdl, true, $bigint);
        $count('updateMany', ...$withRecords($updateMany('DECIMAL(65,30)', 'v.k'), $records));
        $seed($bigintDdl, false, $bigint);
        $count('upsertMany', ...$withRecords($upsertMany('DECIMAL(65,30)', 'v.k', 'jt.k'), $records));

        // A string (UUID) key, read as unquoted text.
        $uuid = static fn (int $i): string => sprintf("'0b0d8a52-7a7e-4c43-9a8e-%012d'", $i);
        $records = [['k' => trim($uuid(1), "'"), 'name' => 'mine', 'tenant_id' => 1], ['k' => trim($uuid(14), "'"), 'name' => 'mine', 'tenant_id' => 1]];
        $textDdl = '(id INT AUTO_INCREMENT PRIMARY KEY, k VARCHAR(36) NOT NULL, tenant_id INT NOT NULL, name VARCHAR(64))';
        $seed($textDdl, true, $uuid);
        $count('updateMany, UUID key', ...$withRecords($updateMany('JSON', 'JSON_UNQUOTE(v.k)'), $records));
        $seed($textDdl, false, $uuid);
        $count('upsertMany, UUID key', ...$withRecords($upsertMany('JSON', 'JSON_UNQUOTE(v.k)', 'JSON_UNQUOTE(jt.k)'), $records));

        self::assertSame([], $failures);
    }

    /**
     * The `writeReturningSQL` leaf runs the keys it is given: the read before the write takes the last part of the write
     * (its WHERE) with the items the call keeps, and `counted` fails a write that wrote another number of rows.
     */
    // @verifies CRUD-4-1
    public function testWriteReturningSqlRunsTheKeysItIsGiven(): void
    {
        $t = $this->t;
        $this->table('(a INT NOT NULL, b VARCHAR(10) NOT NULL, v INT NOT NULL, PRIMARY KEY (a, b))', "INSERT INTO {$t} (a, b, v) VALUES (1, 'x', 0), (1, 'y', 0), (2, 'x', 0)");
        $item = static fn (bool $skipped, string $sql, mixed $param): \stdClass => (object) ['skipped' => $skipped, 'sql' => $sql, 'params' => [$param]];
        $where = static fn (array $items): \stdClass => (object) ['lead' => ' WHERE ', 'join' => ' AND ', 'items' => $items, 'tail' => '', 'tailParams' => [], 'needed' => false];
        $set = (object) ['lead' => ' SET ', 'join' => ', ', 'items' => [$item(false, 'v = ?', 5)], 'tail' => '', 'tailParams' => [], 'needed' => true];
        $opts = static fn (\stdClass $where): \stdClass => (object) ['db' => null, 'parts' => [$set, $where], 'guard' => null, 'cast' => null];
        $locked = self::keys(['before' => self::read("SELECT a, b FROM {$t}", [], ' ORDER BY a, b FOR UPDATE')]);
        self::assertSame([['a' => '1', 'b' => 'x'], ['a' => '1', 'b' => 'y']], $this->write("UPDATE {$t}", [], $locked, $opts($where([$item(false, 'a = ?', 1), $item(true, 'b = ?', 'q')]))));
        self::assertSame(['5', '5', '0'], $this->column("SELECT v FROM {$t} ORDER BY a, b"));

        // The read names one row, and the DELETE deletes two.
        $counted = self::keys(['before' => self::read("SELECT a, b FROM {$t} WHERE a = ? AND b = ?", [2, 'x'], ' ORDER BY a, b FOR UPDATE'), 'counted' => true]);
        try {
            $this->write("DELETE FROM {$t} WHERE a = ?", [1], $counted);
            self::fail('a write that wrote another number of rows than were read must fail');
        } catch (\RuntimeException $e) {
            self::assertStringContainsString('the write wrote 2 row(s), and 1 key(s) were read', $e->getMessage());
        }
        self::assertSame(['5', '5', '0'], $this->column("SELECT v FROM {$t} ORDER BY a, b"), 'the transaction is rolled back');
    }
}
