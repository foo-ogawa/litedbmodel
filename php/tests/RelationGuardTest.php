<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use BehaviorContractsNative\BehaviorError;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\LimitExceededError;
use PHPUnit\Framework\TestCase;

/**
 * The RELATION runaway guard (#160) inside the `executeSQL` leaf, over a real in-memory sqlite.
 *
 * The PHP leg of "the same behaviour in all five languages" — the twin of the rust
 * `relation_guard_trips_on_the_raw_child_rows_sqlite`, the go `TestExecuteSQL_RelationGuardOnRawChildRows`,
 * the python `test_relation_guard_trips_on_the_raw_child_rows` and the TS conformance guard vectors.
 * The cap rides on the transport because the RAW child rows exist nowhere else: past `group` the graph
 * is already nested, and SCP itself has no throw.
 */
final class RelationGuardTest extends TestCase
{
    use RelationThroughLeavesTrait;

    /** @var callable */
    private $executeSQL;

    protected function setUp(): void
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        $pdo->exec("INSERT INTO t (id, v) VALUES (1,'a'), (2,'b'), (3,'c')");
        $this->executeSQL = self::boundLeaves($pdo, 'sqlite')['executeSQL'];
    }

    /**
     * Run the read with (or without) the cap the emitter bakes onto a guarded fetch: it is the `guard`
     * FIELD of the control record, and an UNCAPPED read carries no record at all (the emitter omits
     * the port entirely on a bounded, uncapped statement).
     */
    private function read(?\stdClass $guard): array
    {
        $ports = [
            'sql' => 'SELECT id, v FROM t ORDER BY id',
            'params' => [],
        ];
        if ($guard !== null) {
            $ports['opts'] = (object) ['db' => null, 'parts' => null, 'guard' => $guard, 'cast' => null];
        }
        return ($this->executeSQL)($ports);
    }

    private static function cap(int $limit): \stdClass
    {
        return (object) ['limit' => $limit, 'model' => 't', 'relation' => 'things'];
    }

    // @verifies LIMIT-1, GEN-10-01
    public function testOverTheCapThrowsWithTheExactBatchCount(): void
    {
        // A runaway is a typed litedbmodel policy error: the leaf THROWS it (the TS leaf throws the same class).
        try {
            $this->read(self::cap(2));
            self::fail('a relation batch over its cap must throw');
        } catch (LimitExceededError $e) {
            self::assertSame(2, $e->limit);
            self::assertSame(3, $e->count);          // the rows the read gave
            self::assertSame('relation', $e->context);
            self::assertSame('t', $e->model);
            self::assertSame('things', $e->relation);
            self::assertStringContainsString(
                "relation 'things' on t returned 3 records, but limit is 2",
                $e->getMessage(),
            );
        }
    }

    // @verifies LIMIT-1
    public function testWithinTheCapReturnsTheRows(): void
    {
        self::assertCount(3, $this->read(self::cap(3)));
    }

    // @verifies LIMIT-1
    public function testAnUncappedStatementIsNeverChecked(): void
    {
        // No `guard` port at all — the byte-unchanged path every non-relation statement takes.
        self::assertCount(3, $this->read(null));
    }

    /**
     * README.md@a93f47ca line 948 (LimitExceededError) and line 978 ("LIMIT N+1"): the relation has a hardLimit of 2, so 3 of
     * the 5 rows are read. `count` is the rows read.
     */
    // @verifies LIMIT-1-01, FR-031-01
    public function testAReadOverItsLimitFailsAndReadsNoMoreThanOneRowOver_sqlite(): void
    {
        $pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE conf_users (id INTEGER PRIMARY KEY, name TEXT, post_count INTEGER)');
        $pdo->exec("INSERT INTO conf_users VALUES (7, 'Ann', 5)");
        $pdo->exec('CREATE TABLE conf_posts (id INTEGER PRIMARY KEY, author_id INTEGER, title TEXT, status TEXT, created_at TEXT)');
        $pdo->exec("INSERT INTO conf_posts VALUES (1, 7, 'a', NULL, ''), (2, 7, 'b', NULL, ''), (3, 7, 'c', NULL, ''), (4, 7, 'd', NULL, ''), (5, 7, 'e', NULL, '')");
        $behaviors = require __DIR__ . '/../conformance/behaviors_sqlite.php';
        $over = null;
        try {
            Leaves::withTransport($pdo, 'sqlite', static fn (): array => $behaviors::usersWithCappedPosts());
        } catch (BehaviorError $e) {
            $over = $e->getPrevious();
        }
        self::assertInstanceOf(LimitExceededError::class, $over);
        self::assertSame([2, 3], [$over->limit, $over->count]);
    }
}
