<?php

declare(strict_types=1);

/**
 * Raw-driver SDK-baseline ORM-bench cell (php leg) — the apples-to-apples twin of the native-codegen
 * cell {@see \LiteDbModel\Bench\OrmBench}.
 *
 * Runs the SAME 19 ORM ops over the SAME canonical fixture and the SAME in-memory sqlite storage the
 * native cell uses (`new PDO('sqlite::memory:')`), but every op is HAND-WRITTEN SQL issued straight at
 * PDO. The vendored `litedbmodel_runtime` and the bc-generated `behaviors_<dialect>.php` are NOT loaded
 * and NOT in the path — this file is a self-contained raw-PDO cell (no composer autoload).
 *
 * Fairness (a strawman SDK invalidates the comparison):
 *   - SAME storage: in-memory sqlite (no file → no fsync/WAL the native in-memory cell never pays).
 *   - Prepared-statement REUSE: each op's SQL is prepared once and the PDOStatement cached by SQL text
 *     ($stmts), re-executed with fresh params across iterations — matching the native runtime's
 *     prepared-statement cache (`PdoConnection` in `php/src/ExecutionContext.php`, keyed on the
 *     same SQL text and shared by its non-tx and tx connections), not a re-parse-per-call strawman.
 *     Until #257 that parity was claimed here and did NOT hold: the native runtime re-prepared on
 *     every call while this cell did not, so php's native÷sdk ratio was reported worse than it was.
 *   - N+1-FREE relations: parent read → pluck keys → ONE batched child read (WHERE fk IN (…)) → group
 *     in memory, the SAME query counts the native cell proves (nestedFindAll=2, nestedRelations=3,
 *     compositeRelations=3, batch write=1, RETURNING-chained tx = BEGIN + body + COMMIT).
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
function benchSetup(string $dialect = 'sqlite'): array
{
    static $docs = [];
    return $docs[$dialect] ??= lm_bench_load_setup($dialect);
}

const OPS = [
    'findAll', 'filterPaginateSort', 'findFirst', 'findUnique',
    'nestedFindAll', 'nestedFindFirst', 'nestedFindUnique', 'nestedRelations', 'compositeRelations',
    'create', 'update', 'upsert', 'createMany', 'upsertMany', 'updateMany',
    'nestedCreate', 'nestedUpsert', 'nestedUpdate', 'delete',
];
// The ops that write, which run in a transaction.
const WRITE_OPS = [
    'create', 'update', 'upsert', 'createMany', 'upsertMany', 'updateMany',
    'nestedCreate', 'nestedUpsert', 'nestedUpdate', 'delete',
];

const RELATION_QUERY_COUNTS = [
    'nestedFindAll' => 2, 'nestedFindFirst' => 2, 'nestedFindUnique' => 2,
    'nestedRelations' => 3, 'compositeRelations' => 3,
];
// Batch write: BEGIN + ONE statement for N records + COMMIT.
const BATCH_QUERY_COUNTS = ['createMany' => 3, 'upsertMany' => 3, 'updateMany' => 3];
// tx: BEGIN + body + COMMIT — the same count the native cell proves, since the baseline issues the same
// statements (a MySQL RETURNING write plus its recovery is ONE logical statement in both surfaces).
const TX_STMT_COUNTS = ['nestedCreate' => 4, 'nestedUpsert' => 4, 'nestedUpdate' => 4, 'delete' => 4];

/**
 * The ONE exec seam. All DB access rides these methods, so the prepared-statement cache and the
 * statement counter (safety proof) each live in one place.
 */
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

    public function __construct(public \PDO $pdo, public string $dialect = 'sqlite')
    {
    }

    private function prep(string $sql): \PDOStatement
    {
        return $this->stmts[$sql] ??= $this->pdo->prepare($sql);
    }

    /** @param list<mixed> $params @return list<array<int,mixed>> */
    public function query(string $sql, array $params = []): array
    {
        $this->count++;
        $stmt = $this->prep($sql);
        $stmt->execute($params);
        $out = $stmt->fetchAll(\PDO::FETCH_NUM);
        $this->rows += count($out);
        return $out;
    }

    /** @param list<mixed> $params */
    /**
     * Run a write and report what the driver says about it: the last insert id (MySQL's and SQLite's;
     * PostgreSQL has none of its own here — it executes RETURNING itself and so never needs one) and the
     * affected-row count.
     *
     * @param list<mixed> $params
     * @return array{insertId:?int,affected:int}
     */
    public function exec(string $sql, array $params = []): array
    {
        $this->count++;
        $stmt = $this->prep($sql);
        $stmt->execute($params);
        $insertId = $this->dialect === 'postgres' ? null : (int) $this->pdo->lastInsertId();
        return ['insertId' => $insertId, 'affected' => $stmt->rowCount()];
    }

    /** param-free control statement (BEGIN / COMMIT). */
    public function execRaw(string $sql): void
    {
        $this->count++;
        $this->pdo->exec($sql);
    }

    /**
     * A write that hands back the id of the row it wrote — the ` RETURNING id` the authored native module
     * declares for every id-chaining write (benchmark/crosslang/native-model.ts). The baseline issues the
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
     * @param array{writeSql:string,selectSql:string,binds:list<array{kind:string,index?:int}>,lockSql:string,lockBinds:list<array{kind:string,index?:int}>,keyCols:list<string>}|null $recovery
     */
    public function writeReturningId(string $sql, array $params, ?array $recovery): int
    {
        if ($recovery === null) {
            return (int) $this->query($sql, $params)[0][0];
        }
        if ($recovery['lockSql'] !== '') {
            // An UPDATE (#361): lock and key its rows BEFORE the write, then recover the written rows by
            // those keys. The lock read is below the runtime's seam, so it is neither counted nor tallied.
            $locked = $this->fetchRows($recovery['lockSql'], bindRecovery($recovery['lockBinds'], $params, ['insertId' => null, 'affected' => 0]));
            $this->exec($recovery['writeSql'], $params);
            if ($locked === []) {
                throw new \RuntimeException("the UPDATE locked no row, so there is no id to return ({$recovery['writeSql']})");
            }
            $keys = array_merge(...$locked);
            $rows = $this->recoverRows(keyedSelectSql($recovery, count($locked)), $keys);
            if (count($rows) !== count($locked)) {
                throw new \RuntimeException('the UPDATE locked ' . count($locked) . ' row(s) but its recovery found ' . count($rows) . " ({$recovery['writeSql']})");
            }
            return (int) $rows[0][0];
        }
        $wrote = $this->exec($recovery['writeSql'], $params);
        $bound = bindRecovery($recovery['binds'], $params, $wrote);
        return (int) $this->recoverRows($recovery['selectSql'], $bound)[0][0];
    }

    /**
     * Fetch belonging to the logical statement just issued: rows tallied, statement count not bumped.
     *
     * @param list<mixed> $params
     * @return list<array<int,mixed>>
     */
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
    private function fetchRows(string $sql, array $params): array
    {
        $stmt = $this->prep($sql);
        $stmt->execute($params);
        return $stmt->fetchAll(\PDO::FETCH_NUM);
    }
}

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

function seed(Db $db): void
{
    foreach (array_merge(benchSetup($db->dialect)['delete'], benchSetup($db->dialect)['insert']) as $stmt) {
        \lm_bench_seed_apply($db->pdo, $stmt); // runs on the PDO directly (off-seam) → never counted
    }
}

/**
 * One relation level's key set as the ONE param the captured SQL expects — never N placeholders, or the baseline would
 * run different SQL. The statement says which encoding it wants: a PostgreSQL array (`= ANY(?::bigint[])`), or JSON,
 * where a composite key is a pair.
 *
 * @param list<int>|list<array{0:int,1:int}> $keys
 */
function keyParam(array $keys, string $sql): string
{
    return str_contains($sql, '[])') ? '{' . implode(',', $keys) . '}' : json_encode($keys, JSON_THROW_ON_ERROR);
}

/**
 * A PostgreSQL array literal (`{1,2,3}`), bound as TEXT and cast by the statement's own `::int[]` /
 * `::text[]` — so it needs no driver-specific array support.
 *
 * @param list<mixed> $values
 */
function pgArrayLiteral(array $values): string
{
    $one = static fn ($v) => is_int($v) || is_float($v)
        ? (string) $v
        : '"' . str_replace(['\\', '"'], ['\\\\', '\\"'], (string) $v) . '"';
    return '{' . implode(',', array_map($one, $values)) . '}';
}

/**
 * An UPDATE recovery's selectSql completed for $rows locked keys: one `(?, …)` tuple per row in keyCols
 * order, then ` ORDER BY <keyCols>` — the keyedSelectSql of src/scp/makesql/mysql-returning.ts. The lock
 * read returns exactly keyCols, so a locked row binds as is.
 *
 * @param array{selectSql:string,keyCols:list<string>} $recovery
 */
function keyedSelectSql(array $recovery, int $rows): string
{
    $tuple = '(' . implode(', ', array_fill(0, count($recovery['keyCols']), '?')) . ')';
    return $recovery['selectSql'] . '(' . implode(', ', array_fill(0, $rows, $tuple)) . ') ORDER BY ' . implode(', ', $recovery['keyCols']);
}

/**
 * The recovering SELECT's params, from the write's own params and what the driver reported — the
 * `bindReselect` of src/scp/makesql/mysql-returning.ts, where these kinds are defined. A kind the driver
 * cannot answer is a HARD failure: recovering the wrong rows quietly is what this path removes.
 *
 * @param list<array{kind:string,index?:int}> $binds
 * @param list<mixed> $params
 * @param array{insertId:?int,affected:int} $wrote
 * @return list<mixed>
 */
function bindRecovery(array $binds, array $params, array $wrote): array
{
    $out = [];
    foreach ($binds as $b) {
        if ($b['kind'] === 'param') {
            $out[] = $params[$b['index']];
            continue;
        }
        if ($wrote['insertId'] === null) {
            throw new \RuntimeException("recovery binds '{$b['kind']}', but this driver reported no insert id");
        }
        $out[] = match ($b['kind']) {
            'lastId' => $wrote['insertId'],
            'highId' => $wrote['insertId'] + max(1, $wrote['affected']),
            default => throw new \RuntimeException("unknown recovery bind kind '{$b['kind']}'"),
        };
    }
    return $out;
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

// ── the rows a read answers (the same as the native cell's) ──────────────────────────────────────────
// The generated module checks each cell for its declared type and answers `\stdClass` rows, the children of a relation
// under its name. The baseline does both in the plainest way: one pass over the rows of each statement, one check per
// cell, no other copy. The last result is held in $GLOBALS['benchSink'] so the interpreter keeps it.

function wrong(string $field, string $expected, mixed $value): \UnexpectedValueException
{
    return new \UnexpectedValueException("{$field}: expected {$expected}, got " . get_debug_type($value));
}

/** @return list<\stdClass> */
function users(array $rows): array
{
    $out = [];
    foreach ($rows as [$id, $email, $name]) {
        if (!is_int($id)) {
            throw wrong('User.id', 'int', $id);
        }
        if ($email !== null && !is_string($email)) {
            throw wrong('User.email', 'string', $email);
        }
        if ($name !== null && !is_string($name)) {
            throw wrong('User.name', 'string', $name);
        }
        $out[] = (object) ['email' => $email, 'id' => $id, 'name' => $name];
    }
    return $out;
}

/** `filterPaginateSort`'s rows, every column of a post. @return list<\stdClass> */
function postsFull(array $rows): array
{
    $out = [];
    foreach ($rows as [$id, $title, $content, $flag, $authorId, $createdAt]) {
        if (!is_int($id)) {
            throw wrong('Post.id', 'int', $id);
        }
        if ($title !== null && !is_string($title)) {
            throw wrong('Post.title', 'string', $title);
        }
        if ($content !== null && !is_string($content)) {
            throw wrong('Post.content', 'string', $content);
        }
        if ($flag !== null && !is_int($flag)) {
            throw wrong('Post.published', 'int', $flag);
        }
        if ($authorId !== null && !is_int($authorId)) {
            throw wrong('Post.author_id', 'int', $authorId);
        }
        if ($createdAt !== null && !is_string($createdAt)) {
            throw wrong('Post.created_at', 'string', $createdAt);
        }
        $out[] = (object) ['author_id' => $authorId, 'content' => $content, 'created_at' => $createdAt, 'id' => $id, 'published' => $flag, 'title' => $title];
    }
    return $out;
}

function withPosts(Db $db, array $users, string $sql): array
{
    if ($users === []) {
        return $users;
    }
    $byId = [];
    foreach ($users as $user) {
        $user->posts = [];
        $byId[$user->id] = $user;
    }
    foreach ($db->query($sql, [keyParam(array_keys($byId), $sql)]) as [$id, $title, $authorId]) {
        if (!is_int($id)) {
            throw wrong('Post.id', 'int', $id);
        }
        if ($title !== null && !is_string($title)) {
            throw wrong('Post.title', 'string', $title);
        }
        if (!is_int($authorId)) {
            throw wrong('Post.author_id', 'int', $authorId);
        }
        $byId[$authorId]->posts[] = (object) ['author_id' => $authorId, 'id' => $id, 'title' => $title];
    }
    return $users;
}

function withPostsAndComments(Db $db, array $users, string $postSql, string $commentSql): array
{
    if ($users === []) {
        return $users;
    }
    $byUser = $byPost = [];
    foreach ($users as $user) {
        $user->posts = [];
        $byUser[$user->id] = $user;
    }
    foreach ($db->query($postSql, [keyParam(array_keys($byUser), $postSql)]) as [$id, $title, $authorId]) {
        if (!is_int($id)) {
            throw wrong('Post.id', 'int', $id);
        }
        if ($title !== null && !is_string($title)) {
            throw wrong('Post.title', 'string', $title);
        }
        if (!is_int($authorId)) {
            throw wrong('Post.author_id', 'int', $authorId);
        }
        $byUser[$authorId]->posts[] = $byPost[$id] = (object) ['author_id' => $authorId, 'comments' => [], 'id' => $id, 'title' => $title];
    }
    if ($byPost !== []) {
        foreach ($db->query($commentSql, [keyParam(array_keys($byPost), $commentSql)]) as [$id, $body, $postId]) {
            if (!is_int($id)) {
                throw wrong('Comment.id', 'int', $id);
            }
            if ($body !== null && !is_string($body)) {
                throw wrong('Comment.body', 'string', $body);
            }
            if (!is_int($postId)) {
                throw wrong('Comment.post_id', 'int', $postId);
            }
            $byPost[$postId]->comments[] = (object) ['body' => $body, 'id' => $id, 'post_id' => $postId];
        }
    }
    return $users;
}

/** `compositeRelations`: both relations are keyed by a pair of columns. @param list<string> $sql */
function tenantUsers(Db $db, array $sql): array
{
    $users = $keys = $byUser = [];
    foreach ($db->query($sql[0]) as [$tenantId, $userId, $name]) {
        if (!is_int($tenantId)) {
            throw wrong('TenantUser.tenant_id', 'int', $tenantId);
        }
        if (!is_int($userId)) {
            throw wrong('TenantUser.user_id', 'int', $userId);
        }
        if ($name !== null && !is_string($name)) {
            throw wrong('TenantUser.name', 'string', $name);
        }
        $keys[] = [$tenantId, $userId];
        $users[] = $byUser[$tenantId][$userId] = (object) ['name' => $name, 'posts' => [], 'tenant_id' => $tenantId, 'user_id' => $userId];
    }
    if ($users === []) {
        return $users;
    }
    $postKeys = $byPost = [];
    foreach ($db->query($sql[1], [keyParam($keys, $sql[1])]) as [$tenantId, $postId, $userId, $title]) {
        if (!is_int($tenantId)) {
            throw wrong('TenantPost.tenant_id', 'int', $tenantId);
        }
        if (!is_int($postId)) {
            throw wrong('TenantPost.post_id', 'int', $postId);
        }
        if (!is_int($userId)) {
            throw wrong('TenantPost.user_id', 'int', $userId);
        }
        if ($title !== null && !is_string($title)) {
            throw wrong('TenantPost.title', 'string', $title);
        }
        $postKeys[] = [$tenantId, $postId];
        $byUser[$tenantId][$userId]->posts[] = $byPost[$tenantId][$postId] = (object) ['comments' => [], 'post_id' => $postId, 'tenant_id' => $tenantId, 'title' => $title, 'user_id' => $userId];
    }
    if ($postKeys !== []) {
        foreach ($db->query($sql[2], [keyParam($postKeys, $sql[2])]) as [$tenantId, $commentId, $postId, $body]) {
            if (!is_int($tenantId)) {
                throw wrong('TenantComment.tenant_id', 'int', $tenantId);
            }
            if (!is_int($commentId)) {
                throw wrong('TenantComment.comment_id', 'int', $commentId);
            }
            if (!is_int($postId)) {
                throw wrong('TenantComment.post_id', 'int', $postId);
            }
            if ($body !== null && !is_string($body)) {
                throw wrong('TenantComment.body', 'string', $body);
            }
            $byPost[$tenantId][$postId]->comments[] = (object) ['body' => $body, 'comment_id' => $commentId, 'post_id' => $postId, 'tenant_id' => $tenantId];
        }
    }
    return $users;
}

/**
 * Run ONE op, issuing the statements the GENERATED module issues for this dialect ($sqlList =
 * $setup['ops'][$op], captured at the runtime seam). The baseline hand-writes no SQL: the report divides
 * native by sdk, which only isolates the runtime's cost if both send the DB the same statements. What
 * stays hand-written is what a raw-driver user writes: param binding, decode, grouping children into
 * parents, and the transaction bracket of an op that writes.
 *
 * @param array<string,mixed> $doc
 */
function runOp(Db $db, array $doc, string $op, int $it): void
{
    if (!in_array($op, WRITE_OPS, true)) {
        runBody($db, $doc, $op, $it);
        return;
    }
    $db->execRaw('BEGIN');
    runBody($db, $doc, $op, $it);
    $db->execRaw('COMMIT');
}

/** @param array<string,mixed> $doc */
function runBody(Db $db, array $doc, string $op, int $it): void
{
    $sqlList = $doc['ops'][$op];
    $inp = \lm_bench_op_input($doc, $op, $it);
    $rec = static fn (int $i): ?array => \lm_bench_recovery($doc, $op, $i);
    switch ($op) {
        case 'findAll':
            $GLOBALS['benchSink'] = users($db->query($sqlList[0]));
            break;
        case 'filterPaginateSort':
            $GLOBALS['benchSink'] = postsFull($db->query($sqlList[0], [$inp['published']]));
            break;
        case 'findFirst':
            $GLOBALS['benchSink'] = users($db->query($sqlList[0], [$inp['name']]))[0] ?? null;
            break;
        case 'findUnique':
            $GLOBALS['benchSink'] = users($db->query($sqlList[0], [$inp['email']]))[0] ?? null;
            break;
        case 'nestedFindAll':
            $GLOBALS['benchSink'] = withPosts($db, users($db->query($sqlList[0])), $sqlList[1]);
            break;
        case 'nestedFindFirst':
            $GLOBALS['benchSink'] = withPosts($db, users($db->query($sqlList[0], [$inp['name']])), $sqlList[1])[0] ?? null;
            break;
        case 'nestedFindUnique':
            $GLOBALS['benchSink'] = withPosts($db, users($db->query($sqlList[0], [$inp['email']])), $sqlList[1])[0] ?? null;
            break;
        case 'nestedRelations':
            $GLOBALS['benchSink'] = withPostsAndComments($db, users($db->query($sqlList[0])), $sqlList[1], $sqlList[2]);
            break;
        case 'compositeRelations':
            $GLOBALS['benchSink'] = tenantUsers($db, $sqlList);
            break;
        case 'create':
            $db->exec($sqlList[0], [$inp['email'], $inp['name']]);
            break;
        case 'update':
            $db->exec($sqlList[0], [$inp['name'], $inp['id']]);
            break;
        case 'upsert':
            $db->exec($sqlList[0], [$inp['email'], $inp['name']]);
            break;
        case 'createMany':
        case 'upsertMany':
        case 'updateMany':
            // The SAME 10 records the native module writes, bound the way the statement asks for them.
            $db->exec($sqlList[0], batchParams($db, $inp['rows'], $sqlList[0], \lm_bench_batch_columns($doc, $op)));
            break;
        case 'nestedCreate':
            $uid = $db->writeReturningId($sqlList[0], [$inp['email'], $inp['name']], $rec(0));
            $db->exec($sqlList[1], [$uid, $inp['title']]);
            break;
        case 'nestedUpsert':
            $uid = $db->writeReturningId($sqlList[0], [$inp['email'], $inp['name']], $rec(0));
            $db->exec($sqlList[1], [$uid, $inp['title']]);
            break;
        case 'nestedUpdate':
            // The generated runner chains the dependent UPDATE off the id the first UPDATE returned; taking
            // the id from the input instead would skip a statement's worth of work.
            $uid = $db->writeReturningId($sqlList[0], [$inp['name'], $inp['id']], $rec(0));
            $db->exec($sqlList[1], [$inp['title'], $uid]);
            break;
        case 'delete':
            $uid = $db->writeReturningId($sqlList[0], [$inp['email'], $inp['name']], $rec(0));
            $db->exec($sqlList[1], [$uid]);
            break;
        default:
            throw new \RuntimeException("unknown op {$op}");
    }
}

function measure(string $dialect, int $reps, int $warmup): void
{
    $db = openDb($dialect);
    $doc = benchSetup($dialect);
    echo "cell,dialect,op,iter,us,rows\n";
    foreach (OPS as $op) {
        seed($db); // re-seed before each op (matches the native cell)
        // One UN-TIMED probe measures the rows this op moves — the per-row denominator (#170).
        $db->rows = 0;
        runOp($db, $doc, $op, 0);
        $rows = $db->rows;
        for ($it = 0; $it < $warmup; $it++) {
            runOp($db, $doc, $op, $it + 1);
        }
        for ($it = 0; $it < $reps; $it++) {
            // Unique iteration id: the probe took 0, so warmup/timed start at 1.
            $g = $it + $warmup + 1;
            $t = hrtime(true);
            runOp($db, $doc, $op, $g);
            $us = intdiv(hrtime(true) - $t, 1000);
            echo "sdk,{$dialect},{$op},{$it},{$us},{$rows}\n";
        }
    }
}

function safety(string $dialect): void
{
    $db = openDb($dialect);
    $doc = benchSetup($dialect);
    $expected = RELATION_QUERY_COUNTS + BATCH_QUERY_COUNTS + TX_STMT_COUNTS;
    // EVERY op, with the rows it moves — the surface that lets this baseline's row yield be compared
    // against the native cell's (#170), not just the guarded statement counts.
    echo str_pad('op', 22) . str_pad('statements', 12) . "rows\n";
    foreach (OPS as $op) {
        seed($db);
        $db->count = 0;
        $db->rows = 0;
        runOp($db, $doc, $op, 0);
        $got = $db->count;
        $want = $expected[$op] ?? null;
        if ($want !== null && $got !== $want) {
            throw new \RuntimeException("{$op} statement-count regression: got {$got}, expect {$want}");
        }
        // The machine-readable half, in the ONE format every cell prints, so `run-cells.sh` can hold the
        // ten cells to the same statements and rows per op instead of eyeballing ten tables.
        echo "proof,sdk,{$dialect},{$op},{$got},{$db->rows}\n";
        echo str_pad($op, 22) . str_pad((string) $got, 12) . $db->rows . "\n";
    }
}

// ── argv dispatch ────────────────────────────────────────────────────────────────────────────────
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
