<?php

declare(strict_types=1);

/**
 * Raw-driver SDK-baseline ORM-bench cell (php leg) — the apples-to-apples twin of the native-codegen
 * cell {@see \LiteDbModel\Bench\OrmBench}.
 *
 * Runs the SAME 19 ORM ops over the SAME canonical fixture and the SAME in-memory sqlite storage the
 * native cell uses (`new PDO('sqlite::memory:')`), but every op is HAND-WRITTEN SQL issued straight at
 * PDO. The vendored `litedbmodel_runtime` and the bc-generated `behaviors_generated.php` are NOT loaded
 * and NOT in the path — this file is a self-contained raw-PDO cell (no composer autoload).
 *
 * Fairness (a strawman SDK invalidates the comparison):
 *   - SAME storage: in-memory sqlite (no file → no fsync/WAL the native in-memory cell never pays).
 *   - Prepared-statement REUSE: each op's SQL is prepared once and the PDOStatement cached by SQL text
 *     ($stmts), re-executed with fresh params across iterations — matching the native runtime's
 *     prepared-statement cache (`PreparedStatements` in `php/src/ExecutionContext.php`, keyed on the
 *     same SQL text and shared by its non-tx and tx connections), not a re-parse-per-call strawman.
 *     Until #257 that parity was claimed here and did NOT hold: the native runtime re-prepared on
 *     every call while this cell did not, so php's native÷sdk ratio was reported worse than it was.
 *   - N+1-FREE relations: parent read → pluck keys → ONE batched child read (WHERE fk IN (…)) → group
 *     in memory, the SAME query counts the native cell proves (nestedFindAll=2, nestedRelations=3,
 *     compositeRelations=3, a write = BEGIN + body + COMMIT).
 *   - SAME seed + inputs as the native twin: the small canonical nested fixture (mirrored from OrmBench
 *     — the fixture each isolated cell carries), re-seeded before each op, and the SAME per-op inputs
 *     (findUnique=user1, update id=1, …).
 *
 * Usage:
 *   php orm_bench_sdk/main.php <dialect> [reps] [warmup]   # print the CSV (cell,dialect,op,iter,us,rows)
 *   php orm_bench_sdk/main.php safety <dialect>            # assert + print the safety counts
 */

// ── the canonical fixture from the ONE seed SSoT (benchmark/crosslang/.setup/sqlite.json, emitted from
//    orm-domain.ts) — the SAME fixture the native twin loads. Shared TEST DATA, not covered code. ─────
require_once __DIR__ . '/../lm_bench_setup.php';
/**
 * The cached setup doc: `schema` (drop+create, applied once) + `delete`+`insert` (the canonical
 * 110-user fixture, per op). Cached so the JSON is read once.
 *
 * @return array{schema:list<string>,delete:list<string>,insert:list<string>}
 */
// @implements BENCH-1
function benchSetup(string $dialect = 'sqlite'): array
{
    static $docs = [];
    return $docs[$dialect] ??= lm_bench_load_setup($dialect);
}

// @implements BENCH-1
const OPS = [
    'findAll', 'filterPaginateSort', 'findFirst', 'findUnique',
    'nestedFindAll', 'nestedFindFirst', 'nestedFindUnique', 'nestedRelations', 'compositeRelations',
    'create', 'update', 'upsert', 'createMany', 'upsertMany', 'updateMany',
    'nestedCreate', 'nestedUpsert', 'nestedUpdate', 'delete',
];

// @implements BENCH-1
const RELATION_QUERY_COUNTS = [
    'nestedFindAll' => 2, 'nestedFindFirst' => 2, 'nestedFindUnique' => 2,
    'nestedRelations' => 3, 'compositeRelations' => 3,
];
// A write is BEGIN + body + COMMIT — the same count the native cell proves, since the baseline issues the same
// statements (a MySQL RETURNING write plus its recovery is ONE logical statement in both surfaces).
// @implements BENCH-1
const TX_STMT_COUNTS = [
    'create' => 3, 'update' => 3, 'upsert' => 3, 'createMany' => 3, 'upsertMany' => 3, 'updateMany' => 3,
    'nestedCreate' => 4, 'nestedUpsert' => 4, 'nestedUpdate' => 4, 'delete' => 4,
];

/**
 * The ONE exec seam. All DB access rides these methods, so the prepared-statement cache and the
 * statement counter (safety proof) each live in one place.
 */
// @implements BENCH-1
final class Db
{
    /** @var array<string,\PDOStatement> per-SQL prepared-statement cache (reused across iterations) */
    private array $stmts = [];
    public int $count = 0;
    /**
     * Rows this hand-written baseline scanned (#170) — the report's per-row denominator, and the proof the
     * baseline moved the SAME rows the native cell did (a baseline that fetched fewer would post a
     * flattering ratio).
     */
    public int $rows = 0;

    // @implements BENCH-1
    public function __construct(public \PDO $pdo, public string $dialect = 'sqlite')
    {
    }

    // @implements BENCH-1
    private function prep(string $sql): \PDOStatement
    {
        return $this->stmts[$sql] ??= $this->pdo->prepare($sql);
    }

    /**
     * Bind by VALUE TYPE, not as text. PDO's default is a string bind, which PostgreSQL refuses to
     * compare against an integer column (`operator does not exist: integer = text`); sqlite and MySQL
     * coerce, so the sqlite pilot never saw it. One place, so every op binds the same way.
     *
     * @param list<mixed> $params
     */
    // @implements BENCH-1
    private function bindAll(\PDOStatement $stmt, array $params): void
    {
        foreach ($params as $i => $v) {
            $type = is_int($v) ? \PDO::PARAM_INT : (is_bool($v) ? \PDO::PARAM_BOOL : (is_null($v) ? \PDO::PARAM_NULL : \PDO::PARAM_STR));
            $stmt->bindValue($i + 1, $v, $type);
        }
    }

    /** @param list<mixed> $params @return list<array<int,mixed>> */
    // @implements BENCH-1
    public function query(string $sql, array $params = []): array
    {
        $this->count++;
        $stmt = $this->prep($sql);
        $this->bindAll($stmt, $params);
        $stmt->execute();
        $out = $stmt->fetchAll(\PDO::FETCH_NUM);
        $this->rows += count($out);
        return $out;
    }

    /**
     * Run a write and give its insert id (MySQL's and SQLite's; PostgreSQL has none of its own here — it executes RETURNING
     * itself and so never needs one).
     *
     * @param list<mixed> $params
     */
    // @implements BENCH-1
    public function exec(string $sql, array $params = []): ?int
    {
        $this->count++;
        $stmt = $this->prep($sql);
        $this->bindAll($stmt, $params);
        $stmt->execute();
        return $this->dialect === 'postgres' ? null : (int) $this->pdo->lastInsertId();
    }

    /** param-free control statement (BEGIN / COMMIT). */
    // @implements BENCH-1
    public function execRaw(string $sql): void
    {
        $this->count++;
        $this->pdo->exec($sql);
    }

    /**
     * A write that hands back the id of the row it wrote — the ` RETURNING id` the authored native module
     * declares for every id-chaining write (benchmark/crosslang/behaviors.ts). The baseline issues the
     * SAME statement and reads the SAME row back, so the two surfaces do equal work.
     *
     * $recovery is the artifact's entry for this statement: null wherever the database executes the
     * RETURNING itself, and on MySQL — which cannot parse it — the write with the clause stripped plus the
     * keyed SELECT that recovers the written rows, both from the library's own buildMysqlReselect
     * (benchmark/crosslang/derive-ops.ts). It belongs to the SAME logical statement — the runtime's seam
     * counts a MySQL RETURNING write as one (its recovery runs below the seam) while counting the row it
     * recovers — so the rows are tallied and the statement count is not bumped a second time.
     *
     * @param list<mixed> $params
     * @param array{writeSql:string,selectSql:string,binds:list<int>,idColumn:string}|null $recovery
     */
    // @implements BENCH-1
    public function writeReturningId(string $sql, array $params, ?array $recovery): int
    {
        if ($recovery === null) {
            return (int) $this->query($sql, $params)[0][0];
        }
        $insertId = $this->exec($recovery['writeSql'], $params);
        if ($recovery['idColumn'] !== '') {
            $this->rows++;
            return (int) $insertId;
        }
        $bound = array_map(static fn (int $i): mixed => $params[$i], $recovery['binds']);
        return (int) $this->recoverRows($recovery['selectSql'], $bound)[0][0];
    }

    /**
     * Fetch belonging to the logical statement just issued: rows tallied, statement count not bumped.
     *
     * @param list<mixed> $params
     * @return list<array<int,mixed>>
     */
    // @implements BENCH-1
    private function recoverRows(string $sql, array $params): array
    {
        $out = $this->fetchRows($sql, $params);
        $this->rows += count($out);
        return $out;
    }

    /**
     * A fetch that counts nothing — the body of recoverRows, and on its own the lock read of an UPDATE's
     * MySQL RETURNING recovery (below the runtime's seam).
     *
     * @param list<mixed> $params
     * @return list<array<int,mixed>>
     */
    // @implements BENCH-1
    private function fetchRows(string $sql, array $params): array
    {
        $stmt = $this->prep($sql);
        $this->bindAll($stmt, $params);
        $stmt->execute();
        return $stmt->fetchAll(\PDO::FETCH_NUM);
    }
}

// @implements BENCH-1
function openDb(string $dialect = 'sqlite'): Db
{
    // The raw PDO for ONE target — the SAME database the native cell of that dialect uses (#145
    // invariant 1), seeded from the SAME `.setup/<dialect>.json` (invariant 2). Raw driver only: no
    // litedbmodel runtime, no generated module (invariant 6). Unknown/unreachable = LOUD failure.
    if ($dialect === 'sqlite') {
        $pdo = new \PDO('sqlite::memory:');
    } elseif ($dialect === 'postgres') {
        $host = getenv('TEST_DB_HOST') ?: 'localhost';
        $port = (int) (getenv('TEST_DB_PORT') ?: 5433);
        $name = getenv('TEST_DB_NAME') ?: 'testdb';
        $pdo = new \PDO("pgsql:host={$host};port={$port};dbname={$name}", getenv('TEST_DB_USER') ?: 'testuser', getenv('TEST_DB_PASSWORD') ?: 'testpass');
    } elseif ($dialect === 'mysql') {
        $host = getenv('TEST_MYSQL_HOST') ?: '127.0.0.1';
        $port = (int) (getenv('TEST_MYSQL_PORT') ?: 3307);
        $name = getenv('TEST_MYSQL_DB') ?: 'testdb';
        $pdo = new \PDO("mysql:host={$host};port={$port};dbname={$name}", getenv('TEST_MYSQL_USER') ?: 'testuser', getenv('TEST_MYSQL_PASSWORD') ?: 'testpass', [\PDO::ATTR_EMULATE_PREPARES => false]);
    } else {
        throw new \RuntimeException("orm_bench_sdk: unknown target '{$dialect}' (sqlite|postgres|mysql)");
    }
    $pdo->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
    $pdo->setAttribute(\PDO::ATTR_STRINGIFY_FETCHES, false);
    foreach (benchSetup($dialect)['schema'] as $stmt) {
        \lm_bench_seed_apply($pdo, $stmt);
    }
    return new Db($pdo, $dialect);
}

// @implements BENCH-1
function seed(Db $db): void
{
    foreach (array_merge(benchSetup($db->dialect)['delete'], benchSetup($db->dialect)['insert']) as $stmt) {
        \lm_bench_seed_apply($db->pdo, $stmt); // runs on the PDO directly (off-seam) → never counted
    }
}

/**
 * One relation level's key set as the params the captured SQL expects: on PostgreSQL an array per key column
 * (= ANY(?::t[]) / unnest(?::t[], ?::t[])), on MySQL and SQLite one JSON array (JSON_TABLE(?) / json_each(?)), of
 * tuples for a composite key; never N placeholders. The array cast in the statement says which.
 *
 * @param non-empty-list<list<int>> $tuples
 * @return list<int|string>
 */
// @implements BENCH-1
function keyParams(array $tuples, string $sql): array
{
    if (str_contains($sql, ' = ?')) { // the children of one parent: the key itself
        return $tuples[0];
    }
    if (pgArrayCast($sql)) {
        return array_map(static fn (int $column): string => pgArrayLiteral(array_column($tuples, $column)), array_keys($tuples[0]));
    }
    return [json_encode(count($tuples[0]) === 1 ? array_column($tuples, 0) : $tuples, JSON_THROW_ON_ERROR)];
}

/** True when the statement casts its param to a PostgreSQL array (`::int[]` / `::text[]`). */
// @implements BENCH-1
function pgArrayCast(string $sql): bool
{
    return preg_match('/::\w+\[\]/', $sql) === 1;
}

/**
 * A PostgreSQL array literal (`{1,2,3}`), bound as TEXT and cast by the statement's own `::int[]` /
 * `::text[]` — so it needs no driver-specific array support.
 *
 * @param list<mixed> $values
 */
// @implements BENCH-1
function pgArrayLiteral(array $values): string
{
    $one = static fn ($v) => is_int($v) || is_float($v)
        ? (string) $v
        : '"' . str_replace(['\\', '"'], ['\\\\', '\\"'], (string) $v) . '"';
    return '{' . implode(',', array_map($one, $values)) . '}';
}

/**
 * A batch write's record set as the param(s) the captured statement expects: ONE JSON array on
 * MySQL/SQLite, one array PER COLUMN on PostgreSQL (its UNNEST form takes column arrays). The payload
 * repeats once per `?` — updateMany's SET subquery and its WHERE each read it.
 *
 * @param list<array<string,mixed>> $records
 * @param list<string> $columns
 * @return list<string>
 */
// @implements BENCH-1
function batchParams(Db $db, array $records, string $sql, array $columns): array
{
    if ($db->dialect === 'postgres') {
        // One array per column, in the order the statement's own UNNEST alias list names them
        // (`batchColumns`, read off the SQL by derive-ops.ts). Sorting the record's keys agreed with the
        // statement only by accident.
        $one = array_map(static fn (string $c) => pgArrayLiteral(array_column($records, $c)), $columns);
    } else {
        $one = [json_encode($records, JSON_THROW_ON_ERROR)];
    }
    $reps = max(1, (int) round(substr_count($sql, '?') / count($one)));
    $out = [];
    for ($i = 0; $i < $reps; $i++) {
        $out = array_merge($out, $one);
    }
    return $out;
}

// ── nested materialization (fair vs the native cell) ─────────────────────────────────────────────────
// The native ORM assembles a nested TYPED object graph: each parent record with its child list nested
// under the relation key (the runtime group_children builds it; the generated de-box holds it). The SDK
// mirrors that — decode every selected column into a plain typed object and ATTACH the grouped children
// into their parent BY MOVE (assign the grouped array into $parent->children; PHP objects are by-handle,
// so no child is cloned). The fully-assembled list-of-parents is held in $GLOBALS['benchSink'] so the
// interpreter keeps it. Payload fields (email/name/title/body) are decoded-then-held (the same decode the
// native pays) but never read downstream — only the key columns drive the grouping.
/**
 * `filterPaginateSort`'s row — the FULL projection the native module declares as `PostFullRow`. A read is
 * only usable as data once its columns are in typed properties, so the baseline materializes this exactly
 * as the native cell de-boxes into its own row type; stopping at PDO's numeric array would compare a
 * decode against no decode.
 */
// @implements BENCH-1
final class SdkPostFull
{
    // @implements BENCH-1
    public function __construct(
        public int $id,
        public ?string $title,
        public ?string $content,
        public ?int $published,
        public ?int $authorId,
        public ?string $createdAt,
    ) {
    }
}

// @implements BENCH-1
final class SdkUser
{
    /** @var list<SdkPost> */
    public array $posts = [];

    // @implements BENCH-1
    public function __construct(public int $id, public ?string $email, public ?string $name)
    {
    }
}
// @implements BENCH-1
final class SdkPost
{
    /** @var list<SdkComment> */
    public array $comments = [];

    // @implements BENCH-1
    public function __construct(
        public int $id,
        public ?string $title,
        public ?string $content,
        public ?int $published,
        public ?int $authorId,
        public ?string $createdAt,
    ) {
    }
}
// @implements BENCH-1
final class SdkComment
{
    // @implements BENCH-1
    public function __construct(public int $id, public ?string $body, public ?int $postId)
    {
    }
}
// @implements BENCH-1
final class SdkTenantUser
{
    /** @var list<SdkTenantPost> */
    public array $posts = [];

    // @implements BENCH-1
    public function __construct(public int $tenantId, public int $userId, public ?string $name)
    {
    }
}
// @implements BENCH-1
final class SdkTenantPost
{
    /** @var list<SdkTenantComment> */
    public array $comments = [];

    // @implements BENCH-1
    public function __construct(public int $tenantId, public int $postId, public ?int $userId, public ?string $title)
    {
    }
}
// @implements BENCH-1
final class SdkTenantComment
{
    // @implements BENCH-1
    public function __construct(public int $tenantId, public int $commentId, public ?int $postId, public ?string $body)
    {
    }
}

/** @param list<array<int,mixed>> $userRows @return list<SdkUser> */
// @implements BENCH-1
function materializeUsersPosts(Db $db, array $userRows, string $childSql): array
{
    $users = [];
    foreach ($userRows as $r) {
        $users[] = new SdkUser($r[0], $r[1], $r[2]);
    }
    if ($users === []) {
        return $users;
    }
    $keys = keyParams(array_map(static fn (SdkUser $u): array => [$u->id], $users), $childSql);
    $byAuthor = [];
    foreach ($db->query($childSql, $keys) as $r) {
        $p = new SdkPost($r[0], $r[1], $r[2], $r[3], $r[4], $r[5]);
        $byAuthor[$p->authorId][] = $p;
    }
    foreach ($users as $u) {
        $u->posts = $byAuthor[$u->id] ?? []; // MOVE the grouped array into the parent
    }
    return $users;
}

/** @param list<array<int,mixed>> $userRows @return list<SdkUser> */
// @implements BENCH-1
function materializeUsersPostsComments(Db $db, array $userRows, string $postSql, string $commentSql): array
{
    $users = [];
    foreach ($userRows as $r) {
        $users[] = new SdkUser($r[0], $r[1], $r[2]);
    }
    if ($users === []) {
        return $users;
    }
    $ukeys = keyParams(array_map(static fn (SdkUser $u): array => [$u->id], $users), $postSql);
    /** @var list<SdkPost> $posts */
    $posts = [];
    foreach ($db->query($postSql, $ukeys) as $r) {
        $posts[] = new SdkPost($r[0], $r[1], $r[2], $r[3], $r[4], $r[5]);
    }
    if ($posts !== []) {
        $pkeys = keyParams(array_map(static fn (SdkPost $p): array => [$p->id], $posts), $commentSql);
        $byPost = [];
        foreach ($db->query($commentSql, $pkeys) as $r) {
            $c = new SdkComment($r[0], $r[1], $r[2]);
            $byPost[$c->postId][] = $c;
        }
        foreach ($posts as $p) {
            $p->comments = $byPost[$p->id] ?? [];
        }
    }
    $byAuthor = [];
    foreach ($posts as $p) {
        $byAuthor[$p->authorId][] = $p;
    }
    foreach ($users as $u) {
        $u->posts = $byAuthor[$u->id] ?? [];
    }
    return $users;
}

/** @return list<SdkTenantUser> */
// @implements BENCH-1
function materializeComposite(Db $db, array $sqlList, int $parents): array
{
    $tusers = [];
    foreach ($db->query($sqlList[0], [$parents]) as $r) {
        $tusers[] = new SdkTenantUser($r[0], $r[1], $r[2]);
    }
    if ($tusers === []) {
        return $tusers;
    }
    $ukeys = keyParams(array_map(static fn (SdkTenantUser $u): array => [$u->tenantId, $u->userId], $tusers), $sqlList[1]);
    /** @var list<SdkTenantPost> $tposts */
    $tposts = [];
    foreach ($db->query($sqlList[1], $ukeys) as $r) {
        $tposts[] = new SdkTenantPost($r[0], $r[1], $r[2], $r[3]);
    }
    if ($tposts !== []) {
        $pkeys = keyParams(array_map(static fn (SdkTenantPost $p): array => [$p->tenantId, $p->postId], $tposts), $sqlList[2]);
        $byPost = [];
        foreach ($db->query($sqlList[2], $pkeys) as $r) {
            $c = new SdkTenantComment($r[0], $r[1], $r[2], $r[3]);
            $byPost[$c->tenantId][$c->postId][] = $c; // composite (tenant_id,post_id) key
        }
        foreach ($tposts as $p) {
            $p->comments = $byPost[$p->tenantId][$p->postId] ?? [];
        }
    }
    $byUser = [];
    foreach ($tposts as $p) {
        $byUser[$p->tenantId][$p->userId][] = $p; // composite (tenant_id,user_id) key
    }
    foreach ($tusers as $u) {
        $u->posts = $byUser[$u->tenantId][$u->userId] ?? [];
    }
    return $tusers;
}

/**
 * The 19 ops (native-cell order). Fixed inputs mirror the php native cell; mutating ops vary their
 * UNIQUE column by $it. Read LIMIT/ORDER shapes match the ops SSoT (== the native generated SQL).
 */
/**
 * Run ONE op, issuing the statements the GENERATED module issues for this dialect ($sqlList =
 * $setup['ops'][$op], captured at the runtime seam). The baseline hand-writes no SQL: the report divides
 * native by sdk, which only isolates the runtime's cost if both send the DB the same statements. What
 * stays hand-written is what a raw-driver user writes: param binding, decode, grouping children into
 * parents, and the transaction bracket.
 *
 * @param array<string,mixed> $inp the inputs, made before the clock starts: an application has them
 */
// @implements BENCH-1
function runOp(Db $db, array $doc, string $op, array $inp): void
{
    if (!isset(TX_STMT_COUNTS[$op])) {
        runStatements($db, $doc, $op, $inp);
        return;
    }
    $db->execRaw('BEGIN');
    try {
        runStatements($db, $doc, $op, $inp);
        $db->execRaw('COMMIT');
    } catch (\Throwable $e) {
        try {
            $db->execRaw('ROLLBACK');
        } catch (\PDOException) {
            // the failure of the write is what the call gives
        }
        throw $e;
    }
}

/** The op's statements, without the transaction every write runs in. */
// @implements BENCH-1
function runStatements(Db $db, array $doc, string $op, array $inp): void
{
    $sqlList = $doc['ops'][$op];
    $rec = static fn (int $i): ?array => \lm_bench_recovery($doc, $op, $i);
    switch ($op) {
        case 'findAll':
            $GLOBALS['benchSink'] = array_map(
                static fn (array $r) => new SdkUser($r[0], $r[1], $r[2]),
                $db->query($sqlList[0]),
            );
            break;
        case 'filterPaginateSort':
            $GLOBALS['benchSink'] = array_map(
                static fn (array $r) => new SdkPostFull($r[0], $r[1], $r[2], $r[3], $r[4], $r[5]),
                $db->query($sqlList[0], [$inp['published']]),
            );
            break;
        case 'findFirst':
            $GLOBALS['benchSink'] = array_map(
                static fn (array $r) => new SdkUser($r[0], $r[1], $r[2]),
                $db->query($sqlList[0], [$inp['name']]),
            );
            break;
        case 'findUnique':
            $GLOBALS['benchSink'] = array_map(
                static fn (array $r) => new SdkUser($r[0], $r[1], $r[2]),
                $db->query($sqlList[0], [$inp['email']]),
            );
            break;
        case 'nestedFindAll':
            $GLOBALS['benchSink'] = materializeUsersPosts($db, $db->query($sqlList[0], [$inp['parents']]), $sqlList[1]);
            break;
        case 'nestedFindFirst':
            $GLOBALS['benchSink'] = materializeUsersPosts($db, $db->query($sqlList[0], [$inp['name']]), $sqlList[1]);
            break;
        case 'nestedFindUnique':
            $GLOBALS['benchSink'] = materializeUsersPosts($db, $db->query($sqlList[0], [$inp['email']]), $sqlList[1]);
            break;
        case 'nestedRelations':
            $GLOBALS['benchSink'] = materializeUsersPostsComments($db, $db->query($sqlList[0], [$inp['parents']]), $sqlList[1], $sqlList[2]);
            break;
        case 'compositeRelations':
            $GLOBALS['benchSink'] = materializeComposite($db, $sqlList, $inp['parents']);
            break;
        case 'create':
            $db->exec($sqlList[0], [$inp['email'], $inp['name']]);
            break;
        case 'update':
            $db->exec($sqlList[0], [$inp['name'], $inp['id']]);
            break;
        case 'upsert':
            // The captured statement declares ` RETURNING id`, so the baseline reads the id back too.
            $sink = $db->writeReturningId($sqlList[0], [$inp['email'], $inp['name']], $rec(0));
            unset($sink);
            break;
        case 'createMany':
        case 'upsertMany':
        case 'updateMany':
            // The SAME 10 records the native module writes, bound the way the statement asks for them.
            $db->exec($sqlList[0], batchParams($db, $inp['rows'], $sqlList[0], \lm_bench_batch_columns($doc, $op)));
            break;
        case 'nestedCreate':
        case 'nestedUpsert':
            $uid = $db->writeReturningId($sqlList[0], [$inp['email'], $inp['name']], $rec(0));
            $db->exec($sqlList[1], [$uid, $inp['title']]);
            break;
        case 'nestedUpdate':
            $db->exec($sqlList[0], [$inp['name'], $inp['id']]);
            $db->exec($sqlList[1], [$inp['title'], $inp['id']]);
            break;
        case 'delete':
            $uid = $db->writeReturningId($sqlList[0], [$inp['email'], $inp['name']], $rec(0));
            $db->exec($sqlList[1], [$uid]);
            break;
        default:
            throw new \RuntimeException("unknown op {$op}");
    }
}

// @implements BENCH-1
function measure(string $dialect, int $reps, int $warmup): void
{
    $db = openDb($dialect);
    $doc = benchSetup($dialect);
    echo "cell,dialect,op,iter,us,rows\n";
    foreach (OPS as $op) {
        seed($db); // re-seed before each op (matches the native cell)
        // One UN-TIMED probe measures the rows this op moves — the per-row denominator (#170).
        $db->rows = 0;
        runOp($db, $doc, $op, \lm_bench_op_input($doc, $op, 0));
        $rows = $db->rows;
        for ($it = 0; $it < $warmup; $it++) {
            runOp($db, $doc, $op, \lm_bench_op_input($doc, $op, $it + 1));
        }
        for ($it = 0; $it < $reps; $it++) {
            // Unique iteration id: the probe took 0, so warmup/timed start at 1.
            $inp = \lm_bench_op_input($doc, $op, $it + $warmup + 1);
            $t = hrtime(true);
            runOp($db, $doc, $op, $inp);
            $us = sprintf('%.3f', (hrtime(true) - $t) / 1000);
            echo "sdk,{$dialect},{$op},{$it},{$us},{$rows}\n";
        }
    }
}

/** The rows a read put into its result: those of the relations in their parents. */
// @implements BENCH-1
function rowsIn(array $rows): int
{
    $n = count($rows);
    foreach ($rows as $row) {
        $n += rowsIn($row->posts ?? []) + rowsIn($row->comments ?? []);
    }
    return $n;
}

// @implements BENCH-1
function safety(string $dialect): void
{
    $db = openDb($dialect);
    $doc = benchSetup($dialect);
    $expected = RELATION_QUERY_COUNTS + TX_STMT_COUNTS;
    // EVERY op, with the rows it moves — the surface that lets this baseline's row yield be compared
    // against the native cell's (#170), not just the guarded statement counts.
    echo str_pad('op', 22) . str_pad('statements', 12) . "rows\n";
    foreach (OPS as $op) {
        seed($db);
        $db->count = 0;
        $db->rows = 0;
        runOp($db, $doc, $op, \lm_bench_op_input($doc, $op, 0));
        $got = $db->count;
        $want = $expected[$op] ?? null;
        if ($want !== null && $got !== $want) {
            throw new \RuntimeException("{$op} statement-count regression: got {$got}, expect {$want}");
        }
        $held = isset(TX_STMT_COUNTS[$op]) ? $db->rows : rowsIn($GLOBALS['benchSink']);
        if ($held !== $db->rows) {
            throw new \RuntimeException("{$op} left rows out: read {$db->rows}, the result holds {$held}");
        }
        // The machine-readable half, in the ONE format every cell prints, so `run-cells.sh` can hold the
        // ten cells to the same statements and rows per op instead of eyeballing ten tables.
        $result = isset(TX_STMT_COUNTS[$op]) ? lm_bench_written_digest($db->pdo, $doc) : lm_bench_digest($GLOBALS['benchSink']);
        $rows = $db->rows;
        foreach ($doc['compared'][$op] ?? [] as $it) {
            runOp($db, $doc, $op, \lm_bench_op_input($doc, $op, $it));
            $result .= '/' . lm_bench_digest($GLOBALS['benchSink']);
        }
        echo "proof,sdk,{$dialect},{$op},{$got},{$rows},{$result}\n";
        echo str_pad($op, 22) . str_pad((string) $got, 12) . $rows . "\n";
    }
}

// ── argv dispatch ────────────────────────────────────────────────────────────────────────────────
// @implements BENCH-1
$args = $_SERVER['argv'];
array_shift($args); // drop the script name
if (($args[0] ?? null) === 'safety') {
    safety($args[1] ?? 'sqlite');
    return;
}
$dialect = $args[0] ?? 'sqlite';
$reps = isset($args[1]) ? (int) $args[1] : 300;
$warmup = isset($args[2]) ? (int) $args[2] : 30;
measure($dialect, $reps, $warmup);
