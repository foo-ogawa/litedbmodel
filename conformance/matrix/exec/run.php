<?php

declare(strict_types=1);

// PHP の実行役。手順を流し、起きた事を 1 行に 1 件ずつ書き出す（期待値は持たない）。

use LiteDbModel\Runtime\ConnectionConfig;
use LiteDbModel\Runtime\ConnectionSetup;
use LiteDbModel\Runtime\ExecutionContext;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\PdoPoolFactory;
use LiteDbModel\Runtime\SqlFailure;

use function LiteDbModel\Runtime\buildRoutingConfig;
use function LiteDbModel\Runtime\currentContext;
use function LiteDbModel\Runtime\execute;
use function LiteDbModel\Runtime\routingContext;
use function LiteDbModel\Runtime\run;
use function LiteDbModel\Runtime\transaction;

require 'php/vendor/autoload.php';
ini_set('serialize_precision', '-1');

final class Rollback extends \Exception
{
}

final class Escaped extends \Exception
{
    public function __construct(public readonly array $got, public readonly \Throwable $failed)
    {
        parent::__construct();
    }
}

function writeLine(array $line): void
{
    echo json_encode($line, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE | JSON_THROW_ON_ERROR), "\n";
}

function readValue(mixed $v): mixed
{
    if (is_array($v)) {
        return array_map(readValue(...), $v);
    }
    if (!$v instanceof \stdClass) {
        return $v;
    }
    if (isset($v->i)) {
        return (int) $v->i;
    }
    if (isset($v->f)) {
        return (float) $v->f;
    }
    return (object) array_map(readValue(...), get_object_vars($v->o));
}

function wireValue(mixed $v): mixed
{
    return match (true) {
        is_int($v) => ['i' => (string) $v],
        is_float($v) => ['f' => json_encode($v)],
        is_array($v) => array_map(wireValue(...), array_values($v)),
        $v instanceof \stdClass => ['o' => (object) array_map(wireValue(...), get_object_vars($v))],
        $v === null, is_bool($v), is_string($v) => $v,
        default => ['type' => get_debug_type($v)],
    };
}

function failureOf(\Throwable $e): array
{
    $f = SqlFailure::of($e);
    $name = (new \ReflectionClass($e))->getShortName();
    return ['e' => ['code' => property_exists($e, 'failureCode') ? $e->failureCode : $name, 'name' => $name, 'kind' => $f?->kind, 'constraint' => $f?->constraint, 'message' => $e->getMessage()]];
}

function attempt(callable $f): array
{
    try {
        return ['v' => wireValue($f())];
    } catch (\Throwable $e) {
        return failureOf($e);
    }
}

final class Db
{
    private ?ExecutionContext $late = null;

    public function __construct(private readonly string $dialect, public readonly ExecutionContext $ctx, private readonly object $module)
    {
    }

    private function call(\stdClass $s, ?ExecutionContext $ctx = null): mixed
    {
        $input = array_map(readValue(...), get_object_vars($s->input));
        return Leaves::withTransport($ctx ?? $this->ctx, $this->dialect, fn (): mixed => [$this->module, $s->entry](...$input));
    }

    /** @param list<\stdClass> $steps */
    public function steps(array $steps, bool $inTx): array
    {
        $got = [];
        foreach ($steps as $i => $s) {
            switch ($s->do) {
                case 'sql':
                    $got[] = attempt(function () use ($s) {
                        run($this->ctx, $s->sql, []);
                        return null;
                    });
                    break;
                case 'query':
                    $got[] = attempt(fn () => execute($this->ctx, $s->sql, []));
                    break;
                case 'share': // 1 行目の子を書き換えて、2 行目の子を読む
                    $got[] = attempt(function () use ($s) {
                        [$a, $b] = $this->call($s);
                        $a->{$s->field}->{$s->column} = 'changed';
                        return $b->{$s->field}->{$s->column};
                    });
                    break;
                case 'after':
                    $got[] = attempt(fn () => $this->call($s, $this->late));
                    break;
                case 'tx':
                    $got[] = $this->tx($s);
                    break;
                default:
                    $failed = null;
                    $got[] = attempt(function () use ($s, &$failed) {
                        try {
                            return $this->call($s);
                        } catch (\Throwable $e) {
                            $failed = $e;
                            throw $e;
                        }
                    });
                    if ($inTx && $failed !== null && $i === count($steps) - 1) {
                        throw new Escaped($got, $failed);
                    }
            }
        }
        return $got;
    }

    private function tx(\stdClass $s): array
    {
        $inner = [];
        try {
            transaction($this->ctx, function () use ($s, &$inner): void {
                $this->late = currentContext($this->ctx);
                try {
                    $inner = $this->steps($s->steps, true);
                } catch (Escaped $e) {
                    $inner = $e->got;
                    throw $e->failed;
                }
                if ($s->end === 'rollback') {
                    throw new Rollback();
                }
            }, null, $this->dialect);
        } catch (Rollback) {
        } catch (\Throwable $e) {
            return ['steps' => $inner, ...failureOf($e)];
        }
        return ['steps' => $inner, 'v' => null];
    }
}

$out = $argv[1];
$plan = json_decode(file_get_contents("$out/plan.json"), false, 512, JSON_THROW_ON_ERROR);
$env = static fn (string $k, string $d): string => getenv($k) ?: $d;
$config = [
    'sqlite' => new ConnectionConfig(driver: 'sqlite', database: ':memory:'),
    'postgres' => new ConnectionConfig(driver: 'postgres', host: $env('TEST_DB_HOST', 'localhost'), port: (int) $env('TEST_DB_PORT', '5433'), user: $env('TEST_DB_USER', 'testuser'), password: $env('TEST_DB_PASSWORD', 'testpass'), database: $env('TEST_DB_NAME', 'testdb')),
    'mysql' => new ConnectionConfig(driver: 'mysql', host: $env('TEST_MYSQL_HOST', '127.0.0.1'), port: (int) $env('TEST_MYSQL_PORT', '3307'), user: $env('TEST_MYSQL_USER', 'testuser'), password: $env('TEST_MYSQL_PASSWORD', 'testpass'), database: $env('TEST_MYSQL_DB', 'testdb')),
];
foreach ($config as $dialect => $at) {
    $connect = static fn () => routingContext(buildRoutingConfig([new ConnectionSetup(new PdoPoolFactory(), $at)])->routing);
    $ctx = $connect();
    foreach ($dialect === 'sqlite' ? $plan->sqlite->ddl : [] as $s) {
        run($ctx, $s, []);
    }
    $module = require "$out/php/$dialect.php";
    $db = new Db($dialect, $ctx, $module);
    $v = execute($db->ctx, $dialect === 'sqlite' ? 'SELECT sqlite_version() AS v' : 'SELECT version() AS v', [])[0]->v;
    $driver = ['sqlite' => 'pdo_sqlite', 'postgres' => 'pdo_pgsql', 'mysql' => 'pdo_mysql'][$dialect];
    writeLine(['dialect' => $dialect, 'driver' => $driver . ' ' . phpversion($driver), 'db' => $v, 'runtime' => 'PHP ' . PHP_VERSION]);
    foreach ($plan->$dialect->cases as $c) {
        if (in_array('php', $c->except, true)) {
            continue;
        }
        foreach ($plan->$dialect->reset as $s) {
            run($db->ctx, $s, []);
        }
        $own = $c->maxPool === null || $dialect === 'sqlite' ? $db : new Db($dialect, $connect(), $module);
        writeLine(['dialect' => $dialect, 'case' => $c->n, 'got' => $own->steps($c->steps, false)]);
    }
}
