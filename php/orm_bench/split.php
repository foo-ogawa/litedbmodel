<?php

declare(strict_types=1);

/**
 * 生成コード + runtime だけの費用を、同じ SQL を出す手書きと交互に測る（計測用。PHP 版）。
 *
 * go/lm_bench/lm_orm_native/split_test.go の PHP 版。同じ 8 ケースを、
 *
 *   surface native = bc が生成した `behaviors_sqlite.php`（php-native）を Leaves::withTransport で束ねて呼ぶ
 *                    （orm_bench/OrmBench.php と同じ呼び方。runtime は php/src）
 *   surface hand   = 同じ SQL・同じ引数を PDO に直接出す手書き（準備済みの文を SQL ごとに使い回す）
 *
 * で測る。方言は sqlite の生成物。
 *
 * 層 runtime: DB を通さない。runtime が受ける口 = PDO / PDOStatement（runtime は prepare・exec と、文の execute・
 *   fetchAll(FETCH_OBJ)・rowCount・closeCursor だけを呼ぶ）を、PDO / PDOStatement を継承した stub で実装し、文ごとに
 *   決まった行（stdClass）を返す。
 *   含まれる: 生成コードの実行・leaf（executeSQL / pluckKeys / groupChildren）・execute/run seam・PdoDriver の文の
 *     キャッシュ・withTransaction・結果の型の検査と整形。stub の行（stdClass）の生成は native / hand で同一。
 *   含まれない: pdo_sqlite の C 実装（文の準備・実行・行の取り出し）・DB 本体。
 * 層 sqlite: 実際の in-memory SQLite（fixture は benchmark/crosslang/.setup/sqlite.json）。ケースの前に再 seed する。
 *
 * 実行（php/ の下で）:
 *   SPLIT_LAYER=runtime php orm_bench/split.php
 *   SPLIT_LAYER=sqlite  php orm_bench/split.php
 * 環境変数: SPLIT_LAYER=runtime|sqlite（既定 runtime）, SPLIT_ROUNDS（既定 10）, SPLIT_SCALE（既定 1.0）
 */

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\ExecutionContext;
use LiteDbModel\Runtime\Leaves;

use function LiteDbModel\Runtime\withTransaction;

// runtime の読み込み: vendor があれば composer の autoload、無ければ composer.json と同じ対応で直に読む
$root = dirname(__DIR__);
if (is_file($root . '/vendor/autoload.php')) {
    require $root . '/vendor/autoload.php';
} else {
    spl_autoload_register(static function (string $cls) use ($root): void {
        $p = 'LiteDbModel\\Runtime\\';
        if (str_starts_with($cls, $p)) {
            $f = $root . '/src/' . str_replace('\\', '/', substr($cls, strlen($p))) . '.php';
            if (is_file($f)) {
                require_once $f;
            }
        }
    });
    foreach (['TxOptions', 'ExecutionContext', 'ConnectionRouting', 'LiveDb', 'Middleware'] as $f) {
        require_once $root . '/src/' . $f . '.php';
    }
}
require_once $root . '/lm_bench_setup.php';

const DIALECT = 'sqlite';
const JSON_FLAGS = JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE;

// ── 文（native が実際に出す文面。stub はこの文面で行を引く。違えば stub が落ちる）──
const Q_USERS = 'SELECT id, email, name FROM benchmark_users ORDER BY id ASC LIMIT 100';
const Q_UNIQUE = 'SELECT id, email, name FROM benchmark_users WHERE email = ? LIMIT 1';
const Q_POSTS = 'SELECT id, title, author_id FROM benchmark_posts WHERE author_id IN (SELECT value FROM json_each(?)) ORDER BY id ASC';
const Q_COMMENTS = 'SELECT id, body, post_id FROM benchmark_comments WHERE post_id IN (SELECT value FROM json_each(?)) ORDER BY id ASC';
const Q_TUSERS = 'SELECT tenant_id, user_id, name FROM benchmark_tenant_users ORDER BY user_id ASC LIMIT 100';
const Q_TPOSTS = "SELECT tenant_id, post_id, user_id, title FROM benchmark_tenant_posts WHERE (benchmark_tenant_posts.tenant_id, benchmark_tenant_posts.user_id) IN (SELECT json_extract(value, '\$[0]'), json_extract(value, '\$[1]') FROM json_each(?)) ORDER BY post_id ASC";
const Q_TCOMMENTS = "SELECT tenant_id, comment_id, post_id, body FROM benchmark_tenant_comments WHERE (benchmark_tenant_comments.tenant_id, benchmark_tenant_comments.post_id) IN (SELECT json_extract(value, '\$[0]'), json_extract(value, '\$[1]') FROM json_each(?)) ORDER BY comment_id ASC";
const Q_CREATE = 'INSERT INTO benchmark_users (email, name) VALUES (?, ?)';
const Q_MANY = "INSERT INTO benchmark_users (email, name) SELECT json_extract(value, '\$.email'), json_extract(value, '\$.name') FROM json_each(?)";
const Q_CREATE_RET = 'INSERT INTO benchmark_users (email, name) VALUES (?, ?) RETURNING id';
const Q_POST_INS = 'INSERT INTO benchmark_posts (author_id, title) VALUES (?, ?)';

// ── stub の PDO: 文ごとに決まった行を返す ──
final class StubStmt extends \PDOStatement
{
    /** @var array{n:int,make:\Closure,rowCount:int} */
    private array $t;
    /** @param array<string,array{n:int,make:\Closure,rowCount:int}> $tables */
    public function __construct(private readonly StubPdo $pdo, private readonly string $sql, array $tables)
    {
        if (!isset($tables[$sql])) {
            throw new \RuntimeException('stub: 知らない文: ' . $sql);
        }
        $this->t = $tables[$sql];
    }

    public function execute(?array $params = null): bool
    {
        if ($this->pdo->recording) {
            $this->pdo->rec[] = [$this->sql, $params ?? []];
        }
        return true;
    }

    public function fetchAll(int $mode = \PDO::FETCH_DEFAULT, mixed ...$args): array
    {
        $n = $this->t['n'];
        $make = $this->t['make'];
        $rows = [];
        for ($i = 0; $i < $n; $i++) {
            $rows[] = $make($i);   // 取り出しのたびに新しい stdClass の行を作る（PDO の FETCH_OBJ と同じ）
        }
        return $rows;
    }

    public function rowCount(): int
    {
        return $this->t['rowCount'];
    }

    public function closeCursor(): bool
    {
        return true;
    }
}

final class StubPdo extends \PDO
{
    public bool $recording = false;
    /** @var list<array{0:string,1:array}> */
    public array $rec = [];
    /** @var array<string,array{n:int,make:\Closure,rowCount:int}> */
    private array $tables = [];

    public function __construct()
    {
        // 親の constructor は呼ばない（接続しない）
    }

    public function put(string $sql, int $n, \Closure $make, int $rowCount = 0): void
    {
        $this->tables[$sql] = ['n' => $n, 'make' => $make, 'rowCount' => $rowCount];
    }

    public function prepare(string $query, array $options = []): \PDOStatement|false
    {
        return new StubStmt($this, $query, $this->tables);
    }

    public function exec(string $statement): int|false
    {
        if ($this->recording) {
            $this->rec[] = [$statement, []];
        }
        return 0;
    }

    public function beginTransaction(): bool
    {
        $this->exec('BEGIN');
        return true;
    }

    public function commit(): bool
    {
        $this->exec('COMMIT');
        return true;
    }

    public function rollBack(): bool
    {
        $this->exec('ROLLBACK');
        return true;
    }
}

/** 検証用: 実 SQLite の PDO に、実行された文と引数を記録させる（計測には使わない）。 */
final class TraceStmt extends \PDOStatement
{
    protected function __construct(private readonly TracePdo $pdo)
    {
    }

    public function execute(?array $params = null): bool
    {
        if ($this->pdo->recording) {
            $this->pdo->rec[] = [$this->queryString, $params ?? []];
        }
        return parent::execute($params);
    }
}

final class TracePdo extends \PDO
{
    public bool $recording = false;
    /** @var list<array{0:string,1:array}> */
    public array $rec = [];

    public function __construct()
    {
        parent::__construct('sqlite::memory:');
        $this->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $this->setAttribute(\PDO::ATTR_STRINGIFY_FETCHES, false);
        $this->setAttribute(\PDO::ATTR_STATEMENT_CLASS, [TraceStmt::class, [$this]]);
    }

    public function exec(string $statement): int|false
    {
        if ($this->recording) {
            $this->rec[] = [$statement, []];
        }
        return parent::exec($statement);
    }

    public function beginTransaction(): bool
    {
        if ($this->recording) {
            $this->rec[] = ['BEGIN', []];
        }
        return parent::beginTransaction();
    }

    public function commit(): bool
    {
        if ($this->recording) {
            $this->rec[] = ['COMMIT', []];
        }
        return parent::commit();
    }

    public function rollBack(): bool
    {
        if ($this->recording) {
            $this->rec[] = ['ROLLBACK', []];
        }
        return parent::rollBack();
    }
}

function newStub(): StubPdo
{
    $s = new StubPdo();
    $ids = static fn (int $n): array => range(1, $n);
    $str = static fn (string $f, int $n): array => array_map(static fn (int $i): string => sprintf($f, $i), range(0, $n - 1));
    $mod = static fn (int $n, int $m): array => array_map(static fn (int $i): int => $i % $m + 1, range(0, $n - 1));

    $uid = $ids(100);
    $uemail = $str('user%d@example.com', 100);
    $uname = $str('User %d', 100);
    $user = static fn (int $i): \stdClass => (object) ['id' => $uid[$i], 'email' => $uemail[$i], 'name' => $uname[$i]];
    $s->put(Q_USERS, 100, $user);
    $s->put(Q_UNIQUE, 1, $user);

    $pid = $ids(1000);
    $ptitle = $str('Post title %d', 1000);
    $pauthor = $mod(1000, 100);
    $s->put(Q_POSTS, 1000, static fn (int $i): \stdClass => (object) ['id' => $pid[$i], 'title' => $ptitle[$i], 'author_id' => $pauthor[$i]]);

    $cid = $ids(10000);
    $cbody = $str('Comment body %d', 10000);
    $cpost = $mod(10000, 1000);
    $s->put(Q_COMMENTS, 10000, static fn (int $i): \stdClass => (object) ['id' => $cid[$i], 'body' => $cbody[$i], 'post_id' => $cpost[$i]]);

    $ttenant = $mod(100, 10);
    $tuname = $str('Tenant user %d', 100);
    $s->put(Q_TUSERS, 100, static fn (int $i): \stdClass => (object) ['tenant_id' => $ttenant[$i], 'user_id' => $uid[$i], 'name' => $tuname[$i]]);

    $tptenant = array_map(static fn (int $i): int => $i % 100 % 10 + 1, range(0, 999));
    $tpuser = $mod(1000, 100);
    $tptitle = $str('Post %d', 1000);
    $s->put(Q_TPOSTS, 1000, static fn (int $i): \stdClass => (object) ['tenant_id' => $tptenant[$i], 'post_id' => $pid[$i], 'user_id' => $tpuser[$i], 'title' => $tptitle[$i]]);

    $tctenant = array_map(static fn (int $i): int => $i % 1000 % 100 % 10 + 1, range(0, 9999));
    $tcbody = $str('Comment %d', 10000);
    $s->put(Q_TCOMMENTS, 10000, static fn (int $i): \stdClass => (object) ['tenant_id' => $tctenant[$i], 'comment_id' => $cid[$i], 'post_id' => $cpost[$i], 'body' => $tcbody[$i]]);

    $s->put(Q_CREATE, 0, static fn (int $i): \stdClass => new \stdClass(), 1);
    $s->put(Q_MANY, 0, static fn (int $i): \stdClass => new \stdClass(), 10);
    $s->put(Q_CREATE_RET, 1, static fn (int $i): \stdClass => (object) ['id' => 7], 1);
    $s->put(Q_POST_INS, 0, static fn (int $i): \stdClass => new \stdClass(), 1);
    return $s;
}

// ── 手書き: PDO に文を直接出し（準備済みの文は SQL ごとに使い回す）、行の stdClass をそのまま検査して使う ──
// 型の検査は生成コードの de-box（int は i64 の int / 整数値の float は int に / string / null 可）と同じ範囲。
final class Hand
{
    /** @var array<string,\PDOStatement> */
    private array $st = [];

    public function __construct(private readonly \PDO $pdo)
    {
    }

    private static function bad(string $f, string $want, mixed $got): never
    {
        throw new \TypeError("want {$want} for {$f}, got " . get_debug_type($got));
    }

    private static function int(mixed $v, string $f): int
    {
        if (\is_float($v) && $v === \floor($v) && $v >= -9223372036854775808.0 && $v < 9223372036854775808.0) {
            return (int) $v;
        }
        self::bad($f, 'int', $v);
    }

    private function stmt(string $sql): \PDOStatement
    {
        return $this->st[$sql] ??= $this->pdo->prepare($sql);
    }

    /** @return list<\stdClass> */
    private function rows(string $sql, array $params): array
    {
        $s = $this->stmt($sql);
        $s->execute($params);
        return $s->fetchAll(\PDO::FETCH_OBJ);
    }

    /** @return list<\stdClass> */
    public function users(string $sql, array $params = []): array
    {
        $rows = $this->rows($sql, $params);
        foreach ($rows as $r) {
            $this->user($r);
        }
        return $rows;
    }

    private function user(\stdClass $r): void
    {
        if (!\is_int($r->id)) {
            $r->id = self::int($r->id, 'id');
        }
        if ($r->email !== null && !\is_string($r->email)) {
            self::bad('email', 'string', $r->email);
        }
        if ($r->name !== null && !\is_string($r->name)) {
            self::bad('name', 'string', $r->name);
        }
    }

    /** 検査: 任意の int 列（null 可なら $opt） */
    private function chkInt(\stdClass $r, string $f, bool $opt): void
    {
        $v = $r->$f;
        if (\is_int($v) || ($opt && $v === null)) {
            return;
        }
        $r->$f = self::int($v, $f);
    }

    private function chkStr(\stdClass $r, string $f): void
    {
        $v = $r->$f;
        if ($v !== null && !\is_string($v)) {
            self::bad($f, 'string', $v);
        }
    }

    /** @return list<\stdClass> */
    private function usersWithPosts(array &$at, array &$ids): array
    {
        $users = $this->rows(Q_USERS, []);
        foreach ($users as $u) {
            $this->user($u);
            $u->posts = [];
            $at[$u->id] = $u;
            $ids[] = $u->id;
        }
        return $users;
    }

    /** @return list<\stdClass> */
    public function nestedFindAll(): array
    {
        $at = [];
        $ids = [];
        $users = $this->usersWithPosts($at, $ids);
        foreach ($this->rows(Q_POSTS, [json_encode($ids, JSON_FLAGS)]) as $p) {
            $this->chkInt($p, 'id', false);
            $this->chkStr($p, 'title');
            $this->chkInt($p, 'author_id', true);
            if ($p->author_id !== null && isset($at[$p->author_id])) {
                $at[$p->author_id]->posts[] = $p;
            }
        }
        return $users;
    }

    /** @return list<\stdClass> */
    public function nestedRelations(): array
    {
        $at = [];
        $ids = [];
        $users = $this->usersWithPosts($at, $ids);
        $pat = [];
        $pids = [];
        foreach ($this->rows(Q_POSTS, [json_encode($ids, JSON_FLAGS)]) as $p) {
            $this->chkInt($p, 'id', false);
            $this->chkStr($p, 'title');
            $this->chkInt($p, 'author_id', true);
            $p->comments = [];
            $pat[$p->id] = $p;
            $pids[] = $p->id;
            if ($p->author_id !== null && isset($at[$p->author_id])) {
                $at[$p->author_id]->posts[] = $p;
            }
        }
        foreach ($this->rows(Q_COMMENTS, [json_encode($pids, JSON_FLAGS)]) as $m) {
            $this->chkInt($m, 'id', true);
            $this->chkStr($m, 'body');
            $this->chkInt($m, 'post_id', true);
            if ($m->post_id !== null && isset($pat[$m->post_id])) {
                $pat[$m->post_id]->comments[] = $m;
            }
        }
        return $users;
    }

    /** @return list<\stdClass> */
    public function compositeRelations(): array
    {
        $users = $this->rows(Q_TUSERS, []);
        $at = [];
        $keys = [];
        foreach ($users as $u) {
            $this->chkInt($u, 'tenant_id', true);
            $this->chkInt($u, 'user_id', true);
            $this->chkStr($u, 'name');
            $u->posts = [];
            if ($u->tenant_id !== null && $u->user_id !== null) {
                $k = $u->tenant_id . ',' . $u->user_id;
                if (!isset($at[$k])) {
                    $at[$k] = $u;
                    $keys[] = [$u->tenant_id, $u->user_id];
                }
            }
        }
        $pat = [];
        $pkeys = [];
        foreach ($this->rows(Q_TPOSTS, [json_encode($keys, JSON_FLAGS)]) as $p) {
            $this->chkInt($p, 'tenant_id', true);
            $this->chkInt($p, 'post_id', true);
            $this->chkInt($p, 'user_id', true);
            $this->chkStr($p, 'title');
            $p->comments = [];
            if ($p->tenant_id === null) {
                continue;
            }
            if ($p->post_id !== null) {
                $k = $p->tenant_id . ',' . $p->post_id;
                if (!isset($pat[$k])) {
                    $pat[$k] = $p;
                    $pkeys[] = [$p->tenant_id, $p->post_id];
                }
            }
            if ($p->user_id !== null) {
                $k = $p->tenant_id . ',' . $p->user_id;
                if (isset($at[$k])) {
                    $at[$k]->posts[] = $p;
                }
            }
        }
        foreach ($this->rows(Q_TCOMMENTS, [json_encode($pkeys, JSON_FLAGS)]) as $m) {
            $this->chkInt($m, 'tenant_id', true);
            $this->chkInt($m, 'comment_id', true);
            $this->chkInt($m, 'post_id', true);
            $this->chkStr($m, 'body');
            if ($m->tenant_id !== null && $m->post_id !== null) {
                $k = $m->tenant_id . ',' . $m->post_id;
                if (isset($pat[$k])) {
                    $pat[$k]->comments[] = $m;
                }
            }
        }
        return $users;
    }

    /** @return list<\stdClass> */
    private function summary(\PDOStatement $s): array
    {
        // runtime の RunInfo は lastInsertRowid を解決しない（0）。生成コードの結果と同じ値にする。
        return [(object) ['changes' => $s->rowCount(), 'lastInsertRowid' => 0]];
    }

    /** @return list<\stdClass> */
    public function create(string $email, string $name): array
    {
        $s = $this->stmt(Q_CREATE);
        $s->execute([$email, $name]);
        return $this->summary($s);
    }

    /**
     * @param list<\stdClass> $rows
     * @return list<\stdClass>
     */
    public function createMany(array $rows): array
    {
        $s = $this->stmt(Q_MANY);
        $s->execute([json_encode($rows, JSON_FLAGS)]);
        return $this->summary($s);
    }

    /** @return list<list<\stdClass>> */
    public function nestedCreate(string $email, string $name, string $title): array
    {
        $this->pdo->beginTransaction();
        try {
            $out = [];
            foreach ($this->rows(Q_CREATE_RET, [$email, $name]) as $r) {
                $this->chkInt($r, 'id', false);
                $s = $this->stmt(Q_POST_INS);
                $s->execute([$r->id, $title]);
                $out[] = $this->summary($s);
            }
            $this->pdo->commit();
            return $out;
        } catch (\Throwable $e) {
            $this->pdo->rollBack();
            throw $e;
        }
    }
}

// ── ケース ──
const CASES = ['findAll', 'findUnique', 'nestedFindAll', 'nestedRelations', 'compositeRelations', 'create', 'createMany', 'nestedCreate'];

/** @var int $seq */
$seq = 0;

function fresh(): string
{
    global $seq;
    return 'split' . (++$seq) . '@x.test';
}

/** @return list<\stdClass> */
function freshMany(string $base): array
{
    $out = [];
    for ($i = 0; $i < 10; $i++) {
        $out[] = (object) ['email' => $base . $i, 'name' => 'Many ' . $i];
    }
    return $out;
}

/** @return \Closure(string, list<\stdClass>): mixed */
function nativeFn(string $cs, \PDO $pdo): \Closure
{
    $mod = require __DIR__ . '/behaviors_sqlite.php';
    $ctx = Context::of($pdo);
    $bound = static fn (callable $f): mixed => Leaves::withTransport($ctx, DIALECT, $f);
    return match ($cs) {
        'findAll' => static fn (string $e, array $m): mixed => $bound(static fn () => $mod::findAll()),
        'findUnique' => static fn (string $e, array $m): mixed => $bound(static fn () => $mod::findUnique(email: 'user1@example.com')),
        'nestedFindAll' => static fn (string $e, array $m): mixed => $bound(static fn () => $mod::nestedFindAll()),
        'nestedRelations' => static fn (string $e, array $m): mixed => $bound(static fn () => $mod::nestedRelations()),
        'compositeRelations' => static fn (string $e, array $m): mixed => $bound(static fn () => $mod::compositeRelations()),
        'create' => static fn (string $e, array $m): mixed => $bound(static fn () => $mod::create(email: $e, name: 'New User')),
        'createMany' => static fn (string $e, array $m): mixed => $bound(static fn () => $mod::createMany(rows: $m)),
        'nestedCreate' => static fn (string $e, array $m): mixed => withTransaction(
            $ctx,
            static fn (ExecutionContext $_tx): mixed => $bound(static fn () => $mod::nestedCreate(email: $e, name: 'New User', title: 'Title')),
        ),
    };
}

/** @return \Closure(string, list<\stdClass>): mixed */
function handFn(string $cs, \PDO $pdo): \Closure
{
    $h = new Hand($pdo);
    return match ($cs) {
        'findAll' => static fn (string $e, array $m): mixed => $h->users(Q_USERS),
        'findUnique' => static fn (string $e, array $m): mixed => $h->users(Q_UNIQUE, ['user1@example.com']),
        'nestedFindAll' => static fn (string $e, array $m): mixed => $h->nestedFindAll(),
        'nestedRelations' => static fn (string $e, array $m): mixed => $h->nestedRelations(),
        'compositeRelations' => static fn (string $e, array $m): mixed => $h->compositeRelations(),
        'create' => static fn (string $e, array $m): mixed => $h->create($e, 'New User'),
        'createMany' => static fn (string $e, array $m): mixed => $h->createMany($m),
        'nestedCreate' => static fn (string $e, array $m): mixed => $h->nestedCreate($e, 'New User', 'Title'),
    };
}

/** stdClass を、キーの順に依らず厳密比較できる配列へ（int と string を区別する）。 */
function norm(mixed $v): mixed
{
    if ($v instanceof \stdClass) {
        $v = (array) $v;
        ksort($v);
    }
    return is_array($v) ? array_map('norm', $v) : $v;
}

/** @return array<string,mixed> */
function setupDoc(): array
{
    static $doc = null;
    return $doc ??= lm_bench_load_setup(DIALECT);
}

function reseed(\PDO $pdo, string $layer): void
{
    if ($layer !== 'sqlite') {
        return;
    }
    $doc = setupDoc();
    foreach (array_merge($doc['delete'], $doc['insert']) as $stmt) {
        $pdo->exec($stmt);
    }
    // AUTOINCREMENT の採番を fixture の直後へ戻す（再 seed の前後で同じ書き込みが同じ rowid になる）
    $pdo->exec("DELETE FROM sqlite_sequence WHERE name IN ('benchmark_users', 'benchmark_posts')");
    $pdo->exec(
        "INSERT INTO sqlite_sequence (name, seq) SELECT 'benchmark_users', MAX(id) FROM benchmark_users "
        . "UNION ALL SELECT 'benchmark_posts', MAX(id) FROM benchmark_posts"
    );
}

function openSqlite(\PDO $db): \PDO
{
    foreach (setupDoc()['schema'] as $stmt) {
        $db->exec($stmt);
    }
    return $db;
}

function plainSqlite(): \PDO
{
    $db = new \PDO('sqlite::memory:');
    $db->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
    $db->setAttribute(\PDO::ATTR_STRINGIFY_FETCHES, false);
    return openSqlite($db);
}

/** 起動時の検証: 同じ仕事（文・引数・BEGIN/COMMIT の数・結果）であることを確かめ、違えば異常終了する。 */
function verifySameWork(string $layer): void
{
    // 実 SQLite の層は、文を記録できる PDO（TracePdo）で検証する（計測は記録の無い素の PDO）
    $pdo = $layer === 'sqlite' ? openSqlite(new TracePdo()) : newStub();
    foreach (CASES as $cs) {
        reseed($pdo, $layer);
        $nat = nativeFn($cs, $pdo);
        $hand = handFn($cs, $pdo);
        $pdo->rec = [];
        $pdo->recording = true;
        $nv = $nat('a@x', freshMany('m'));
        $nrec = $pdo->rec;
        $pdo->recording = false;
        reseed($pdo, $layer);   // 同じ状態から手書きを流す（書き込みの行番号を揃える）
        $pdo->rec = [];
        $pdo->recording = true;
        $hv = $hand('a@x', freshMany('m'));
        $hrec = $pdo->rec;
        $pdo->recording = false;
        if ($nrec === []) {
            fwrite(STDERR, "{$cs}: 文が 1 つも出ていない\n");
            exit(1);
        }
        if ($nrec !== $hrec) {
            fwrite(STDERR, "{$cs}: 文か引数が違う\nnative " . substr(json_encode($nrec), 0, 400) . "\nhand   " . substr(json_encode($hrec), 0, 400) . "\n");
            exit(1);
        }
        if (norm($nv) !== norm($hv)) {
            fwrite(STDERR, "{$cs}: 結果が違う\nnative " . substr(json_encode($nv), 0, 400) . "\nhand   " . substr(json_encode($hv), 0, 400) . "\n");
            exit(1);
        }
    }
    fwrite(STDERR, "verify: 全ケースで文・引数・結果が native と hand で一致\n");
}

// ── 計測 ──
// 1 組の回数。基準は Go 版の perCase。PHP は 1 回あたりが重いので、native が約 140〜250 ms になるよう決めた値（hand は短い）。
const PER_CASE = [
    'runtime' => ['findAll' => 6000, 'findUnique' => 100000, 'nestedFindAll' => 400, 'nestedRelations' => 20, 'compositeRelations' => 16, 'create' => 80000, 'createMany' => 40000, 'nestedCreate' => 40000],
    'sqlite' => ['findAll' => 5000, 'findUnique' => 80000, 'nestedFindAll' => 300, 'nestedRelations' => 15, 'compositeRelations' => 15, 'create' => 30000, 'createMany' => 10000, 'nestedCreate' => 10000],
];

/** @return array{0:float,1:float} [wall_ns/op, cpu_ns/op] */
function timed(int $n, \Closure $f, array $emails, array $many): array
{
    gc_collect_cycles();
    $r0 = getrusage();
    $t0 = hrtime(true);
    for ($i = 0; $i < $n; $i++) {
        $f($emails[$i], $many[$i]);
    }
    $wall = hrtime(true) - $t0;
    $r1 = getrusage();
    $cpu = (($r1['ru_utime.tv_sec'] - $r0['ru_utime.tv_sec']) + ($r1['ru_stime.tv_sec'] - $r0['ru_stime.tv_sec'])) * 1e9
        + (($r1['ru_utime.tv_usec'] - $r0['ru_utime.tv_usec']) + ($r1['ru_stime.tv_usec'] - $r0['ru_stime.tv_usec'])) * 1e3;
    return [$wall / $n, $cpu / $n];
}

/** memory_reset_peak_usage 後の 1 回の呼び出しの peak - 開始（計時とは別に取る）。 */
function bytesPerOp(\Closure $f, string $email, array $many): float
{
    gc_collect_cycles();
    memory_reset_peak_usage();
    $start = memory_get_usage();
    $f($email, $many);
    return (float) (memory_get_peak_usage() - $start);
}

function main(): void
{
    $layer = getenv('SPLIT_LAYER') ?: 'runtime';
    if (!in_array($layer, ['runtime', 'sqlite'], true)) {
        fwrite(STDERR, "SPLIT_LAYER=runtime|sqlite\n");
        exit(1);
    }
    $rounds = (int) (getenv('SPLIT_ROUNDS') ?: 10);
    $scale = (float) (getenv('SPLIT_SCALE') ?: 1.0);
    verifySameWork($layer);
    $pdo = $layer === 'sqlite' ? plainSqlite() : newStub();
    echo "lib,lang,layer,case,surface,round,wall_ns,cpu_ns,allocs,bytes\n";
    foreach (CASES as $cs) {
        reseed($pdo, $layer);
        $n = max(1, (int) round(PER_CASE[$layer][$cs] * $scale));
        $ops = [['native', nativeFn($cs, $pdo)], ['hand', handFn($cs, $pdo)]];
        $prep = static function (int $m): array {
            $emails = [];
            $many = [];
            for ($i = 0; $i < $m; $i++) {
                $emails[] = $e = fresh();
                $many[] = freshMany($e);
            }
            return [$emails, $many];
        };
        $warm = max(intdiv($n, 4), 10);
        foreach ($ops as [, $f]) {
            [$e, $m] = $prep($warm);
            timed($warm, $f, $e, $m);
        }
        for ($r = 0; $r < $rounds; $r++) {
            for ($k = 0; $k < 2; $k++) {
                [$name, $f] = $ops[($k + $r) % 2];
                [$e, $m] = $prep($n);
                [$wall, $cpu] = timed($n, $f, $e, $m);
                [$e2, $m2] = $prep(1);
                $bytes = bytesPerOp($f, $e2[0], $m2[0]);
                printf("litedbmodel,php,%s,%s,%s,%d,%.1f,%.1f,,%.1f\n", $layer, $cs, $name, $r, $wall, $cpu, $bytes);
            }
        }
    }
}

main();
