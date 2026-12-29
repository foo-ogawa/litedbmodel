<?php

declare(strict_types=1);

namespace LiteDbModel\Bench\Layers;

/** The answers of `benchmark/layers/.rows.json`, as the leaves of the generated code get them (layer 1) and as PDO gives them (layer 2). */
// @implements BENCH-2
final class Replay
{
    /** @var array<string, array{input: array<string, mixed>, statements: list<array{sql: string, rows: list<\stdClass>, affected: int}>}> */
    public static array $ops = [];

    /** @var array<string, list<\stdClass>> the rows of a statement, by its text */
    public static array $rows = [];

    /** @var array<string, list<list<mixed>>> those rows as lists */
    public static array $cells = [];

    /** @var array<string, list<int>> the position of each of its columns in them */
    public static array $positions = [];

    /** @var array<string, int> the rows a statement writes */
    public static array $affected = [];

    /** @var list<mixed> the parameters of the last statement that had any */
    public static array $sent = [];

    /** The insert id of a write on MySQL. */
    public static int $insertId;

    // @implements BENCH-2
    public static function load(): void
    {
        $held = json_decode(file_get_contents(__DIR__ . '/../../benchmark/layers/.rows.json'), true, 512, JSON_THROW_ON_ERROR);
        self::$insertId = $held['mysql']['insertId'];
        self::$ops = $held['ops'] + $held['mysql']['ops'];
        foreach (self::$ops as $op) {
            foreach ($op['statements'] as $s) {
                $names = array_column($s['columns'], 'name');
                self::$rows[$s['sql']] = array_map(static fn (array $row): object => (object) array_combine($names, $row), $s['rows']);
                self::$cells[$s['sql']] = $s['rows'];
                self::$positions[$s['sql']] = array_keys($names);
                self::$affected[$s['sql']] = $s['affected'];
            }
        }
    }

    /** @return array<string, mixed> */
    // @implements BENCH-2
    public static function input(string $op): array
    {
        return self::$ops[$op]['input'];
    }

    /** @return list<string> the statements of an operation, as the generated code has them */
    // @implements BENCH-2
    public static function texts(string $op): array
    {
        return array_column(self::$ops[$op]['statements'], 'sql');
    }

    /**
     * @param list<mixed> $params
     * @return list<list<mixed>>
     */
    // @implements BENCH-2
    public static function cells(string $sql, array $params): array
    {
        if ($params !== []) {
            self::$sent = $params;
        }
        return self::$cells[$sql];
    }

    /** @param list<mixed> $params */
    // @implements BENCH-2
    public static function write(string $sql, array $params): int
    {
        self::$sent = $params;
        return self::$affected[$sql];
    }
}

// @implements BENCH-2
Replay::load();

/** A connection of PDO without a server: every result has rows of its own, as one that was read has. */
// @implements BENCH-2
class ReplayPdo extends \PDO
{
    private bool $open = false;

    // @implements BENCH-2
    public function __construct()
    {
    }

    // @implements BENCH-2
    public function prepare(string $query, array $options = []): \PDOStatement
    {
        return new ReplayStatement($query);
    }

    // @implements BENCH-2
    public function exec(string $statement): int
    {
        $this->open = $statement === 'BEGIN';
        return 0;
    }

    // @implements BENCH-2
    public function inTransaction(): bool
    {
        return $this->open;
    }

    // @implements BENCH-2
    public function getAttribute(int $attribute): mixed
    {
        return $attribute === \PDO::ATTR_DRIVER_NAME ? 'pgsql' : null;
    }
}

/** A connection of MySQL. */
// @implements BENCH-2
final class ReplayMysqlPdo extends ReplayPdo
{
    // @implements BENCH-2
    public function getAttribute(int $attribute): mixed
    {
        return $attribute === \PDO::ATTR_DRIVER_NAME ? 'mysql' : null;
    }

    // @implements BENCH-2
    public function lastInsertId(?string $name = null): string
    {
        return (string) Replay::$insertId;
    }
}

// @implements BENCH-2
final class ReplayStatement extends \PDOStatement
{
    // @implements BENCH-2
    public function __construct(private readonly string $sql)
    {
    }

    /** @var array<int, mixed> */
    private array $bound = [];

    // @implements BENCH-2
    public function bindValue(string|int $param, mixed $value, int $type = \PDO::PARAM_STR): bool
    {
        $this->bound[$param] = $value;
        return true;
    }

    // @implements BENCH-2
    public function execute(?array $params = null): bool
    {
        $params ??= array_values($this->bound);
        if ($params !== []) {
            Replay::$sent = $params;
        }
        $this->at = 0;
        return true;
    }

    /** The rows the statement has given. */
    private int $at = 0;

    // @implements BENCH-2
    public function fetch(int $mode = \PDO::FETCH_DEFAULT, int $cursorOrientation = \PDO::FETCH_ORI_NEXT, int $cursorOffset = 0): mixed
    {
        $row = Replay::$rows[$this->sql][$this->at++] ?? null;
        return $row === null ? false : clone $row;
    }

    // @implements BENCH-2
    public function fetchAll(int $mode = \PDO::FETCH_DEFAULT, mixed ...$args): array
    {
        $rows = [];
        $given = Replay::$rows[$this->sql];
        for ($n = count($given); $this->at < $n; $this->at++) {
            $rows[] = $mode === \PDO::FETCH_NUM ? Replay::$cells[$this->sql][$this->at] : clone $given[$this->at];
        }
        return $rows;
    }

    // @implements BENCH-2
    public function rowCount(): int
    {
        return Replay::$affected[$this->sql];
    }

    // @implements BENCH-2
    public function columnCount(): int
    {
        return count((array) (Replay::$rows[$this->sql][0] ?? []));
    }
}
