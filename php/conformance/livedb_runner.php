<?php

declare(strict_types=1);

/**
 * litedbmodel SCP LIVE-DB conformance — the PHP leg (#36 WS7g; leaf/emitter cutover #144).
 *
 * What runs here is the module bc GENERATED for this language from the SAME declaration the TS leg
 * runs (`conformance/declarations.ts` → `lowerBehaviors` → `bc generate --lang php-native`, one module
 * per dialect, written by `conformance/gen-livedb.ts`). The module is native: it calls the runtime's
 * op-agnostic leaf transports ({@see Leaves}) directly. Nothing is replayed from a serialized bundle.
 *
 * The only hand-wiring is what makes the generated entry callable — bind the leaf transport to a live PDO
 * around the call, and call the entry (a static method of the anonymous class `require` returns) with the
 * vector's input bound to its parameters by name ({@see callEntry()}):
 *
 *     Leaves::withTransport($pdo, $dialect, fn () => callEntry($mod, $vector['entry'], (array) $vector['input']));
 *
 * Every vector is compared against what the TS leg observed on the SAME database for the SAME dialect
 * (`conformance/vectors-livedb/livedb.json`): the ORDERED statements the leaf handed the driver, the
 * FULL nested result (relation children and their field values included — a row count is not a
 * check, #150), and the resulting DB state for a write.
 *
 * REAL DBs, no mock, NO silent skip: if PG/MySQL is unreachable it ERRORS OUT (exit 3). SQLite is a database
 * file in the temporary directory, removed when the runner ends. Emits the
 * machine JSON summary as its LAST stdout line:
 *   {"lang":"php-livedb","suites":{"livedb-sqlite":{..},"livedb-pg":{..},"livedb-mysql":{..}},"total_pass",...}
 * exit 0 all pass / 1 any fail / 2 corpus-version mismatch / 3 DB unreachable.
 */

// @implements GEN-15
$root = dirname(__DIR__, 2); // php/conformance -> php -> repo root
require $root . '/php/vendor/autoload.php';
require $root . '/php/conformance/corpus.php';

use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\LimitExceededError;
use LiteDbModel\Runtime\LiveDb;

/** The corpus schema version this leg supports (harness CORPUS_VERSION — fail-closed). */
// @implements GEN-15
const SUPPORTED_CORPUS_VERSION = 5;

// @implements GEN-15
$corpusPath = getenv('LITEDBMODEL_LIVEDB_VECTORS');
if ($corpusPath === false || $corpusPath === '') {
    $corpusPath = $root . '/conformance/vectors-livedb/livedb.json';
}

// ── the statement TAP: what the leaf transport actually handed the driver ─────
//
// A SQL-level middleware on the runtime's OWN seam — the sanctioned interception point, and the SAME
// layer the TS harness taps (`tapSync`/`tapAsyncPool` wrap the connection). What it records is the
// exact driver-bound form: the dynamic (SKIP) WHERE already assembled, `?`→`$N` already rendered,
// array params already encoded. Tapping the `\PDOStatement` instead would log the PG live PDO's
// POST-rewrite text (it turns `$N` back into `?` for PDO_pgsql), which is a driver detail below the
// contract, and would displace the RETURNING-emulating statement class MySQL needs.

/** @var list<array{sql: string, params: list<mixed>}> */
// @implements GEN-2
date_default_timezone_set('UTC'); // the zone the corpus is recorded in
// @implements GEN-2
$GLOBALS['STATEMENT_LOG'] = [];

// @implements GEN-2
LiteDbModel\Runtime\registerMiddleware(LiteDbModel\Runtime\createMiddleware([
    'execute' => function (callable $next, string $sql, array $params): mixed {
        $GLOBALS['STATEMENT_LOG'][] = ['sql' => $sql, 'params' => array_values($params)];
        return $next($sql, $params);
    },
]));

// ── the generated modules ─────────────────────────────────────────────────────

/** Load `php/conformance/behaviors_<dialect>.php` — `bc generate --lang php-native` for this dialect. */
// @implements GEN-1, GEN-15
function loadGenerated(string $root, string $dialect): object
{
    $path = $root . "/php/conformance/behaviors_{$dialect}.php";
    if (!is_file($path)) {
        fwrite(STDERR, "FATAL: {$path} is missing — run `npm run conformance:gen:livedb`\n");
        exit(2);
    }
    return require $path;
}

/** An input with its integers past 2^53, which a JSON number of the corpus cannot hold, as integers. */
// @implements GEN-2, GEN-15
function untagged(mixed $v): mixed
{
    if ($v instanceof \stdClass) {
        $props = get_object_vars($v);
        return array_keys($props) === ['$bigint'] ? (int) $props['$bigint'] : (object) array_map(untagged(...), $props);
    }
    return is_array($v) ? array_map(untagged(...), $v) : $v;
}

// ── one leg ───────────────────────────────────────────────────────────────────

/** The fields of the `LimitExceededError` that `$failure` is, or is raised from; null when there is none. */
// @implements GEN-2, GEN-15, LIMIT-1
function limitError(?\Throwable $failure): ?object
{
    while ($failure !== null && !$failure instanceof LimitExceededError) {
        $failure = $failure->getPrevious();
    }
    if ($failure === null) {
        return null;
    }
    $fields = ['name' => LimitExceededError::NAME, 'limit' => $failure->limit, 'count' => $failure->count, 'context' => $failure->context, 'model' => $failure->model, 'relation' => $failure->relation];
    return (object) array_filter($fields, static fn (mixed $v): bool => $v !== null);
}

/**
 * @param array<string, mixed> $vector
 * @return array{0: bool, 1: string}
 */
// @implements GEN-2, GEN-15
function runVector(object $mod, string $dialect, \PDO $pdo, array $vector): array
{
    $name = (string) $vector['entry'];
    $input = (array) untagged($vector['input']);
    $log = [];
    $want = $vector['expectedResult'];
    $call = static function () use ($mod, $name, $input, $want, &$log): mixed {
        $GLOBALS['STATEMENT_LOG'] = [];
        try {
            $given = callEntry($mod, $name, $input);
            $read = withRelations($given, $want);
            if (!valuesEqual(withRelations($given, $want), $read)) {
                throw new \UnexpectedValueException('the relations read again are others');
            }
            return $read;
        } finally {
            $log = $GLOBALS['STATEMENT_LOG']; // before COMMIT, which runs through the same seam
        }
    };
    $ctx = LiteDbModel\Runtime\Context::of($pdo);
    $writes = isset($vector['expectedDbState']);
    $failure = null;
    try {
        $result = Leaves::withTransport($ctx, $dialect, $writes ? static fn (): mixed => LiteDbModel\Runtime\transaction($ctx, $call, null, $dialect) : $call);
    } catch (\Throwable $e) {
        $failure = $e;
        $result = (object) ['$fails' => true]; // with the error of its own language
        if (!valuesEqual($result, $vector['expectedResult'])) {
            throw $e;
        }
    }
    $problems = [];
    if (isset($vector['expectedError']) && !valuesEqual(limitError($failure), $vector['expectedError'])) {
        $problems[] = 'error ' . canonJson(limitError($failure)) . ' from ' . ($failure === null ? 'no failure' : $failure::class . ': ' . $failure->getMessage()) . ' != ' . canonJson($vector['expectedError']);
    }
    $statements = normalizedStatements($log);
    $expectedStatements = isset($vector['expectedStatements']) ? normalizedStatements(expectedStatementsFor((string) $vector['dialect'], $vector['expectedStatements'])) : $statements;
    if (!valuesEqual($statements, $expectedStatements)) {
        $problems[] = 'statements ' . canonJson($statements) . ' != ' . canonJson($expectedStatements);
    }
    if (!valuesEqual($result, $vector['expectedResult'])) {
        $problems[] = 'result ' . canonJson($result) . ' != ' . canonJson($vector['expectedResult']);
    }
    foreach ($vector['expectedDbState'] ?? [] as $state) {
        $stmt = $pdo->query($state->query);
        $got = $stmt === false ? [] : $stmt->fetchAll(\PDO::FETCH_OBJ);
        // Before PHP 8.4, PDO gives a float of PostgreSQL as its text (Leaves::cast): this reads the table without the library.
        for ($i = 0; \PHP_VERSION_ID < 80400 && $dialect === 'postgres' && $stmt !== false && $i < $stmt->columnCount(); $i++) {
            $column = $stmt->getColumnMeta($i);
            foreach (($column['native_type'] ?? '') === 'float8' ? $got : [] as $row) {
                $row->{$column['name']} = $row->{$column['name']} === null ? null : (float) $row->{$column['name']};
            }
        }
        if (!valuesEqual($got, $state->rows)) {
            $problems[] = "db-state '{$state->query}': " . canonJson($got) . ' != ' . canonJson($state->rows);
        }
    }
    return [count($problems) === 0, implode('; ', $problems)];
}

/**
 * @param list<object> $vectors
 * @param list<string> $schema
 * @param list<string>|null $reset
 * @return array{pass: int, fail: int}
 */
// @implements GEN-15
function runLeg(string $root, string $dialect, \PDO $pdo, array $vectors, array $schema, ?array $reset): array
{
    $tally = ['pass' => 0, 'fail' => 0];
    fwrite(STDERR, "\nlivedb-{$dialect} — " . count($vectors) . " vectors (real {$dialect})\n");
    $mod = loadGenerated($root, $dialect);
    foreach ($vectors as $v) {
        try {
            // Every vector starts from the SAME seeded state the TS leg captured from.
            if ($dialect === 'sqlite') {
                // One transaction: a commit of a database file is a sync to disk.
                $pdo->exec(implode(';', ['BEGIN', ...$schema, 'COMMIT']));
            } else {
                foreach ($schema as $stmt) {
                    $pdo->exec($stmt);
                }
            }
            $schema = $reset ?? $schema;
            [$ok, $detail] = runVector($mod, $dialect, $pdo, (array) $v);
        } catch (\Throwable $e) { // a live-DB failure is a vector FAILURE, never a fake pass
            $ok = false;
            $detail = 'threw: ' . $e->getMessage();
        }
        if ($ok) {
            $tally['pass']++;
            fwrite(STDERR, "  ok  {$v->name}\n");
        } else {
            $tally['fail']++;
            fwrite(STDERR, "  XX  {$v->name}\n      {$detail}\n");
        }
    }
    return $tally;
}

// ── main ──────────────────────────────────────────────────────────────────────

// @implements GEN-15
fwrite(STDERR, "litedbmodel SCP LIVE-DB conformance — PHP runner (bc-generated modules, SQLite file + real PG + MySQL)\n");
$corpus = json_decode((string) file_get_contents($corpusPath));
if (($corpus->corpusVersion ?? null) !== SUPPORTED_CORPUS_VERSION) {
    fwrite(STDERR, 'FAIL-CLOSED: corpusVersion ' . json_encode($corpus->corpusVersion ?? null) . ' != ' . SUPPORTED_CORPUS_VERSION . "\n");
    echo json_encode(['lang' => 'php-livedb', 'suites' => (object) [], 'total_pass' => 0, 'total_fail' => 0, 'version_mismatch' => true]), "\n";
    exit(2);
}
$schema = array_map('strval', $corpus->schema);

// @implements CI-1, GEN-15
$pdos = [];
try {
    $pdos['postgres'] = LiveDb::postgres(
        getenv('TEST_DB_HOST') ?: 'localhost',
        (int) (getenv('TEST_DB_PORT') ?: '5433'),
        getenv('TEST_DB_USER') ?: 'testuser',
        getenv('TEST_DB_PASSWORD') ?: 'testpass',
        getenv('TEST_DB_NAME') ?: 'testdb',
    );
} catch (\Throwable $e) {
    fwrite(STDERR, 'FATAL: Postgres unreachable — ' . $e->getMessage() . "\n");
    exit(3);
}
try {
    $pdos['mysql'] = LiveDb::mysql(
        getenv('TEST_MYSQL_HOST') ?: '127.0.0.1',
        (int) (getenv('TEST_MYSQL_PORT') ?: '3307'),
        getenv('TEST_MYSQL_USER') ?: 'testuser',
        getenv('TEST_MYSQL_PASSWORD') ?: 'testpass',
        getenv('TEST_MYSQL_DB') ?: 'testdb',
    );
} catch (\Throwable $e) {
    fwrite(STDERR, 'FATAL: MySQL unreachable — ' . $e->getMessage() . "\n");
    exit(3);
}

// @implements CI-1, GEN-15
$sqliteFile = (string) tempnam(sys_get_temp_dir(), 'livedb');
register_shutdown_function(static fn (): bool => unlink($sqliteFile));
$pdos['sqlite'] = new \PDO('sqlite:' . $sqliteFile);

// @implements CI-1, GEN-15
$suites = [];
foreach (['sqlite' => 'livedb-sqlite', 'postgres' => 'livedb-pg', 'mysql' => 'livedb-mysql'] as $dialect => $suite) {
    $pdo = $pdos[$dialect];
    $vectors = array_values(array_filter($corpus->vectors, static fn ($v) => $v->dialect === $dialect));
    $suites[$suite] = runLeg($root, $dialect, $pdo, $vectors, [...$schema, ...$corpus->ownSchema->{$dialect}], $corpus->reset->{$dialect} ?? null);
}

// @implements GEN-15
$totalPass = array_sum(array_column($suites, 'pass'));
$totalFail = array_sum(array_column($suites, 'fail'));
fwrite(STDERR, "\n{$totalPass} passed, {$totalFail} failed / " . ($totalPass + $totalFail) . " live-DB vectors\n");
echo json_encode([
    'lang' => 'php-livedb',
    'suites' => $suites,
    'total_pass' => $totalPass,
    'total_fail' => $totalFail,
    'version_mismatch' => false,
]), "\n";
exit($totalFail > 0 ? 1 : 0);
