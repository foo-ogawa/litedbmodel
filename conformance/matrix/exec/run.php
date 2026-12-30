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
use function LiteDbModel\Runtime\execute;
use function LiteDbModel\Runtime\routedTransaction;
use function LiteDbModel\Runtime\routingContext;
use function LiteDbModel\Runtime\run;

require 'php/vendor/autoload.php';
ini_set('serialize_precision', '-1');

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

/** @return array<string, mixed> the relations of a row, read */
function relationsOf(object $v): array
{
    if (!defined($v::class . '::DEFINITION')) {
        return [];
    }
    preg_match_all('/ (\w+):\w+/', substr($v::DEFINITION, (int) strrpos($v::DEFINITION, ')') + 1), $m);
    return array_combine($m[1], array_map(static fn (string $n): mixed => $v->$n(), $m[1]));
}

function wireValue(mixed $v): mixed
{
    return match (true) {
        is_int($v) => ['i' => (string) $v],
        is_float($v) => ['f' => json_encode($v)],
        is_array($v) => array_map(wireValue(...), array_values($v)),
        // 関連は、読み込みのメソッド（今の版の生成コード。名前は DEFINITION の後ろに在る）。
        is_object($v) => ['o' => (object) array_map(wireValue(...), get_object_vars($v) + relationsOf($v))],
        $v === null, is_bool($v), is_string($v) => $v,
        default => ['type' => get_debug_type($v)],
    };
}

function failureOf(\Throwable $e): array
{
    $f = method_exists(SqlFailure::class, 'of') ? SqlFailure::of($e) : null;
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
    public function __construct(private readonly string $dialect, public readonly ExecutionContext $ctx, private readonly object $module)
    {
    }

    /** 宣言がクラスの値は、入れ子もそのクラスにする。 */
    private static function typed(?\ReflectionType $type, mixed $value): mixed
    {
        if (!$type instanceof \ReflectionNamedType || $type->isBuiltin() || !is_object($value) || !class_exists($type->getName())) {
            return $value;
        }
        $class = $type->getName();
        $args = [];
        foreach ((new \ReflectionClass($class))->getConstructor()->getParameters() as $p) {
            if (property_exists($value, $p->getName())) {
                $args[$p->getName()] = self::typed($p->getType(), $value->{$p->getName()});
            }
        }
        return new $class(...$args);
    }

    private function call(\stdClass $s): mixed
    {
        $input = array_map(readValue(...), get_object_vars($s->input));
        foreach ((new \ReflectionMethod($this->module, $s->entry))->getParameters() as $p) {
            if (array_key_exists($p->getName(), $input)) {
                $input[$p->getName()] = self::typed($p->getType(), $input[$p->getName()]);
            }
        }
        return Leaves::withTransport($this->ctx, $this->dialect, fn (): mixed => [$this->module, $s->entry](...$input));
    }

    /** @param list<\stdClass> $steps */
    public function steps(array $steps, bool $inTx): array
    {
        $got = [];
        foreach ($steps as $i => $s) {
            switch ($s->do) {
                case 'query':
                    $got[] = attempt(fn () => execute($this->ctx, $s->sql, []));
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
            routedTransaction($this->ctx, function () use ($s, &$inner): void {
                try {
                    $inner = $this->steps($s->steps, true);
                } catch (Escaped $e) {
                    $inner = $e->got;
                    throw $e->failed;
                }
            }, null, $this->dialect, null);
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
    $ctx = routingContext(buildRoutingConfig([new ConnectionSetup(new PdoPoolFactory(), $at)])->routing);
    foreach ($dialect === 'sqlite' ? $plan->sqlite->ddl : [] as $s) {
        \LiteDbModel\Runtime\Middleware::run(static fn () => run($ctx, $s, []));
    }
    $db = new Db($dialect, $ctx, require "$out/php/$dialect.php");
    foreach ($plan->$dialect->cases as $c) {
        foreach ($plan->$dialect->reset as $s) {
            \LiteDbModel\Runtime\Middleware::run(static fn () => run($db->ctx, $s, []));
        }
        writeLine(['dialect' => $dialect, 'case' => $c->n, 'got' => \LiteDbModel\Runtime\Middleware::run(static fn () => $db->steps($c->steps, false))]);
    }
}
