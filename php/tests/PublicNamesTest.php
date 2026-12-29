<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime\Tests;

use LiteDbModel\Runtime\Context;
use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\Leaves;
use PHPUnit\Framework\TestCase;

/**
 * The public names of the PHP runtime are its classes, interfaces, functions and namespace constants not marked
 * `@internal`, and the API reference (docs/api/php) lists them. Every other name of the namespace carries the mark.
 */
final class PublicNamesTest extends TestCase
{
    // @implements API-1
    private const PHP = __DIR__ . '/..';

    /** @var list<string> the directories and files a test made, removed after it, the last made first */
    private array $made = [];

    protected function tearDown(): void
    {
        foreach (array_reverse($this->made) as $path) {
            is_dir($path) ? rmdir($path) : unlink($path);
        }
        $this->made = [];
    }

    /** @return list<string> the names the API reference lists: the pages its index links, and what it writes in full */
    // @implements API-1
    private static function listed(): array
    {
        $index = file_get_contents(self::PHP . '/../docs/api/php/README.md');
        preg_match_all('/\]\((?:classes|interfaces|functions)\/(\w+)\.md\)/', $index, $pages);
        $from = strpos($index, "\n## Enumerations");
        preg_match_all('/^### (\w+)$/m', substr($index, $from, strpos($index, "\n## Classes") - $from), $written);
        $names = array_values(array_unique(array_merge($pages[1], $written[1])));
        sort($names);

        return $names;
    }

    /** @return array<string,string> the doc comment (or '') of each constant a file declares outside every class */
    // @implements API-1
    private static function constantDocs(string $file): array
    {
        $tokens = array_values(array_filter(
            token_get_all(file_get_contents($file)),
            static fn ($token) => !is_array($token) || ($token[0] !== T_WHITESPACE && $token[0] !== T_COMMENT),
        ));
        $docs = [];
        $doc = '';
        $depth = 0;
        $declaring = false;
        foreach ($tokens as $i => $token) {
            $id = is_array($token) ? $token[0] : $token;
            if ($id === T_DOC_COMMENT) {
                $doc = $token[1];
            } elseif ($id === '{' || $id === T_CURLY_OPEN || $id === T_DOLLAR_OPEN_CURLY_BRACES) {
                [$depth, $doc] = [$depth + 1, ''];
            } elseif ($id === '}') {
                [$depth, $doc] = [$depth - 1, ''];
            } elseif ($id === ';') {
                [$declaring, $doc] = [false, ''];
            } elseif ($id === T_CONST && $depth === 0) {
                $declaring = true;
            } elseif ($declaring && $id === T_STRING && ($tokens[$i + 1] ?? null) === '=') {
                $docs[$token[1]] = $doc;
            }
        }

        return $docs;
    }

    /** @return list<string> what the runtime declares without the `@internal` mark */
    // @implements API-1
    private static function unmarked(): array
    {
        foreach (glob(self::PHP . '/src/*.php') as $file) {
            require_once $file;
        }
        $source = realpath(self::PHP . '/src') . '/';
        $declared = array_merge(
            array_map(static fn (string $name) => new \ReflectionClass($name), [...get_declared_classes(), ...get_declared_interfaces()]),
            array_map(static fn (string $name) => new \ReflectionFunction($name), get_defined_functions()['user']),
        );
        $names = [];
        foreach ($declared as $one) {
            if (str_starts_with((string) $one->getFileName(), $source)
                && !($one instanceof \ReflectionClass && $one->isAnonymous())
                && !str_contains((string) $one->getDocComment(), '@internal')) {
                $names[] = $one->getShortName();
            }
        }
        // the constants of the namespace, whose doc comments reflection does not give before PHP 8.4
        $docs = array_merge(...array_map(self::constantDocs(...), glob(self::PHP . '/src/*.php')));
        foreach (array_keys(get_defined_constants(true)['user']) as $constant) {
            $short = substr($constant, strrpos($constant, '\\') + 1);
            if ($constant === "LiteDbModel\\Runtime\\{$short}" && !str_contains($docs[$short] ?? '', '@internal')) {
                $names[] = $short;
            }
        }
        $names = array_values(array_unique($names));
        sort($names);

        return $names;
    }

    // @verifies API-1-01
    public function testTheNamesNotMarkedInternalAreTheOnesTheApiReferenceLists(): void
    {
        $this->assertContains('DBModel', self::listed());
        $this->assertSame(self::listed(), self::unmarked());
    }

    // @verifies API-1, CONF-3-1
    public function testTheNamesAnApplicationWritesArePublicAndTheOthersAreMarkedInternal(): void
    {
        $public = self::unmarked();
        foreach (['DBModel', 'Middleware', 'TransactionOptions', 'createMiddleware', 'Logger', 'rawExecute', 'rawQuery',
            'SqlFailure', 'LimitExceededError', 'Leaves', 'ConnectionConfig', 'ConnectionSetup', 'RoutingConfig', 'PoolFactory',
            'ExecutionContext', 'LogReceiver'] as $name) {
            $this->assertContains($name, $public);
        }
        $this->assertTrue((new \ReflectionMethod(DBModel::class, 'transaction'))->isPublic());
        $this->assertTrue((new \ReflectionMethod(Leaves::class, 'withTransport'))->isPublic());
        // what runs below the public names
        foreach (['Connection', 'PdoDriver', 'ConnectionRegistry', 'Grouping', 'StaticBundle', 'execute', 'run', 'withTransaction', 'DEFAULT_CONNECTION',
            'METHOD_KINDS'] as $name) {
            $this->assertNotContains($name, $public);
        }
    }

    // @implements API-1
    private function temporary(): string
    {
        $path = tempnam(sys_get_temp_dir(), 'lm');
        unlink($path);
        mkdir($path);
        $this->made[] = $path;

        return $path;
    }

    // @implements API-1
    private function put(string $path, string $text): string
    {
        file_put_contents($path, $text);
        $this->made[] = $path;

        return $path;
    }

    // @implements API-1
    private function database(string $directory): string
    {
        $file = $this->put("{$directory}/app.db", '');
        $pdo = new \PDO("sqlite:{$file}");
        $pdo->exec('CREATE TABLE benchmark_users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT)');
        $pdo->exec("INSERT INTO benchmark_users (email, name) VALUES ('ann@example.com', 'Ann')");

        return $file;
    }

    // @verifies API-1
    public function testAGeneratedModuleIsCalledUnderAConnectionOrAnExecutionContext(): void
    {
        $pdo = new \PDO('sqlite:' . $this->database($this->temporary()));
        $repo = require self::PHP . '/orm_bench/behaviors_sqlite.php';

        foreach ([$pdo, Context::forPdo($pdo)] as $given) {
            $user = Leaves::withTransport($given, 'sqlite', static fn () => $repo::findUnique('ann@example.com'));
            $this->assertSame('Ann', $user->name);
        }
    }

    /**
     * A user's module outside this tree, holding the generated code of its models and declarations typed by the public
     * names, on the package as it is published (the sources its composer.json autoloads): it compiles, its declared
     * types resolve, and it runs.
     */
    // @verifies API-1-02
    public function testAModelOfTheUserCompilesAgainstThePublishedPackage(): void
    {
        $work = $this->temporary();
        $package = "{$work}/package";
        $app = "{$work}/app";
        foreach ([$package, "{$package}/src", $app, "{$app}/behaviors_sqlite"] as $directory) {
            mkdir($directory);
            $this->made[] = $directory;
        }
        foreach (glob(self::PHP . '/src/*.php') as $file) {
            $this->put("{$package}/src/" . basename($file), file_get_contents($file));
        }
        $this->put("{$package}/composer.json", file_get_contents(self::PHP . '/composer.json'));
        foreach (['behaviors_sqlite.php' => 'models.php', 'behaviors_sqlite/rows.php' => 'behaviors_sqlite/rows.php', 'behaviors_sqlite/behaviors.php' => 'behaviors_sqlite/behaviors.php'] as $of => $file) {
            $this->put("{$app}/{$file}", file_get_contents(self::PHP . "/orm_bench/{$of}"));
        }
        $this->put("{$app}/application.php", <<<'PHP'
<?php

declare(strict_types=1);

use BehaviorContractsNative\Bench\User;
use LiteDbModel\Runtime\DBModel;
use LiteDbModel\Runtime\ExecutionContext;
use LiteDbModel\Runtime\Leaves;
use LiteDbModel\Runtime\Middleware;
use LiteDbModel\Runtime\SqlFailure;
use LiteDbModel\Runtime\TransactionOptions;

final class Users
{
    public function __construct(private readonly object $repo)
    {
    }

    public function find(string $email): ?User
    {
        return $this->repo::findUnique($email);
    }

    public function under(\PDO|ExecutionContext $given, string $email): ?User
    {
        return Leaves::withTransport($given, 'sqlite', fn () => $this->find($email));
    }

    public function run(string $database, ?TransactionOptions $options = null): ?User
    {
        DBModel::setConfig(['driver' => 'sqlite', 'database' => $database]);

        return Middleware::run(fn () => $this->find('ann@example.com'));
    }

    public function code(SqlFailure $failure): string
    {
        return $failure->getMessage();
    }
}
PHP);
        $check = $this->put("{$app}/check.php", <<<'PHP'
<?php

declare(strict_types=1);

[, $package, $database] = $argv;
$autoload = json_decode(file_get_contents("{$package}/composer.json"), true, flags: JSON_THROW_ON_ERROR)['autoload'];
spl_autoload_register(static function (string $class) use ($package, $autoload): void {
    foreach ($autoload['psr-4'] as $prefix => $directory) {
        $file = "{$package}/{$directory}" . str_replace('\\', '/', substr($class, strlen($prefix))) . '.php';
        if (str_starts_with($class, $prefix) && is_file($file)) {
            require $file;
        }
    }
});
foreach ($autoload['files'] as $file) {
    require "{$package}/{$file}";
}
$repo = require __DIR__ . '/models.php';
require __DIR__ . '/application.php';

foreach ((new ReflectionClass(Users::class))->getMethods() as $method) {
    $types = [$method->getReturnType()];
    foreach ($method->getParameters() as $parameter) {
        $types[] = $parameter->getType();
    }
    foreach (array_filter($types) as $type) {
        foreach ($type instanceof ReflectionUnionType ? $type->getTypes() : [$type] as $named) {
            if (!$named->isBuiltin() && !class_exists($named->getName()) && !interface_exists($named->getName())) {
                fwrite(STDERR, "{$method->getName()}: no type {$named->getName()}\n");
                exit(1);
            }
        }
    }
}
$used = (new ReflectionClass(LiteDbModel\Runtime\DBModel::class))->getFileName();
$user = (new Users($repo))->run($database);
echo str_starts_with($used, realpath($package) . '/') ? $user->name : $used;
PHP);
        $database = $this->database($app);

        exec(implode(' ', array_map('escapeshellarg', [PHP_BINARY, '-d', 'display_errors=stderr', $check, $package, $database])) . ' 2>&1', $output, $status);

        $this->assertSame([0, 'Ann'], [$status, implode("\n", $output)]);
    }
}
