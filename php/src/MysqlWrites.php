<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * Which parameters of a MySQL statement are written as they are: a `?` that is by itself the value of a column (a `SET`, a row
 * of `VALUES`, a column of the `SELECT` of an INSERT, an `ON DUPLICATE KEY UPDATE`), one that is given there as it is (by a
 * `COALESCE`, `IFNULL`, `IF`, `CASE`, `MAX`, `NULLIF(?, NULL)`, or by a column of a derived table or a CTE that is used for
 * nothing else), or an argument of a `CALL`. The type a parameter is sent as is the type of the value there: a text given to a
 * `BIT` column is stored as its bytes. In a comparison a number would be equal to every text that reads as it, so what may be
 * compared is left out, and so is what goes by a variable or another function.
 *
 * @internal
 */
// @implements COL-8-2
final class MysqlWrites
{
    /** The words of a SELECT before its columns. */
    private const MODIFIERS = ['ALL', 'DISTINCT', 'DISTINCTROW', 'HIGH_PRIORITY', 'STRAIGHT_JOIN', 'SQL_SMALL_RESULT', 'SQL_BIG_RESULT', 'SQL_BUFFER_RESULT', 'SQL_NO_CACHE', 'SQL_CALC_FOUND_ROWS'];
    /** The words that go on with an expression: a `?` before one is a part of it. */
    private const OPERATORS = ['AND', 'OR', 'XOR', 'NOT', 'IS', 'IN', 'LIKE', 'RLIKE', 'REGEXP', 'BETWEEN', 'DIV', 'MOD', 'COLLATE', 'SOUNDS', 'MEMBER'];
    /** The words that end a list of assignments or of columns. */
    private const CLAUSES = ['FROM', 'INTO', 'WHERE', 'GROUP', 'HAVING', 'WINDOW', 'ORDER', 'LIMIT', 'FOR', 'UNION', 'EXCEPT', 'INTERSECT', 'ON'];

    /** @var list<string> the tokens but for spaces and comments: a word in capitals, a `?` or a run of them from the start of an item (`?, ?`), one character of any other text, `'` for a string, and the quote with the name in capitals for a quoted name */
    private array $tokens = [];
    /** @var array<int, list<int>> the numbers of the parameters of each run, from 0, by the index of the token */
    private array $runs = [];
    private int $count = 0;
    /** @var list<int> */
    private array $written = [];
    /** @var array<int, true>|null the tokens that name a column where it is written to, as the value written, or where a table made in the statement defines it; null while the values read are not those of columns */
    private ?array $places = [];

    /**
     * The numbers of those parameters, from 0, of a statement that takes `$count`.
     *
     * @return list<int>
     */
    // @implements COL-8-2
    public static function of(string $sql, int $count): array
    {
        $read = new self($sql, '(?:[^\'\\\\]++|\\\\.|\'\')*+\'', '(?:[^"\\\\]++|\\\\.|"")*+"');
        if ($read->count !== $count && str_contains($sql, '\\')) {
            $read = new self($sql, '(?:[^\']++|\'\')*+\'', '(?:[^"]++|"")*+"'); // sql_mode NO_BACKSLASH_ESCAPES
        }
        if ($read->count !== $count) {
            return [];
        }
        $read->statement();
        if ($read->places !== [] && in_array('SELECT', $read->tokens, true)) {
            $read->tables();
        }
        return $read->written;
    }

    /** `$single` and `$double` read a string from past its opening quote to its end. */
    // @implements COL-8-2
    private function __construct(string $sql, string $single, string $double)
    {
        // A comment is left out, but for the text of `/*! … */`, which MySQL runs.
        preg_match_all("~(?: \\s++ | \\#[^\\n]*+ | --(?=\\s|$)[^\\n]*+ | /\\*!\\d*+ | /\\*.*?\\*/ | \\*/ )(*SKIP)(*F) | '{$single} | \"{$double} | `(?:[^`]++|``)*+` | [\\w\$@\\x80-\\xff]++ | (?<=[(,]|[(,]\\s)\\?(?:\\s*+,\\s*+\\?)*+ | . ~xs", $sql, $found);
        foreach ($found[0] ?? [] as $i => $token) {
            if ($token[0] === '?') {
                $this->runs[$i] = range($this->count, ($this->count += substr_count($token, '?')) - 1);
            } elseif (isset($token[1])) {
                $found[0][$i] = match ($token[0]) {
                    "'" => "'",
                    '`' => '`' . strtoupper(str_replace('``', '`', substr($token, 1, -1))),
                    '"' => '"' . (strlen($token) > 130 ? '' : strtoupper(str_replace('""', '"', substr($token, 1, -1)))), // a name with ANSI_QUOTES
                    default => strtoupper($token),
                };
            } elseif (ctype_lower($token)) {
                $found[0][$i] = strtoupper($token);
            }
        }
        $this->tokens = $found[0] ?? [];
    }

    // @implements COL-8-2
    private function statement(): void
    {
        $at = $this->past(0, ['INSERT', 'REPLACE', 'UPDATE', 'CALL', 'SELECT', 'DELETE']); // past a WITH
        switch ($this->tokens[$at] ?? null) {
            case 'UPDATE':
                $this->assignments($this->past($at, ['SET']) + 1);
                break;
            case 'CALL':
                $this->row($this->past($at, ['(']));
                break;
            case 'INSERT':
            case 'REPLACE':
                $this->inserted($at + 1);
                break;
        }
    }

    /** What an INSERT writes, from the name of its table on. */
    // @implements COL-8-2
    private function inserted(int $at): void
    {
        $from = false; // past the FROM of a SELECT, where parentheses hold a table
        for (;; $at++) {
            $at = $this->past($at, ['VALUES', 'VALUE', 'SET', 'WITH', 'SELECT', 'UNION', 'EXCEPT', 'INTERSECT', '(', 'ON']);
            switch ($this->tokens[$at] ?? null) {
                case null:
                    return;
                case ')': // of a SELECT in parentheses
                    break;
                case 'SET':
                    $at = $this->assignments($at + 1) - 1;
                    break;
                case 'WITH':
                    $at = $this->past($at + 1, ['SELECT']) - 1;
                    break;
                case 'SELECT':
                    $at = $this->columns($at + 1) - 1;
                    $from = true;
                    break;
                case 'UNION':
                case 'EXCEPT':
                case 'INTERSECT':
                    $from = false;
                    break;
                case 'ON':
                    if (array_slice($this->tokens, $at, 4) === ['ON', 'DUPLICATE', 'KEY', 'UPDATE']) {
                        $this->assignments($at + 4);
                        return;
                    }
                    break;
                case '(':
                    // The columns of the table, or a SELECT in parentheses.
                    if ($from || !in_array($this->tokens[$at + 1] ?? null, ['SELECT', '(', 'WITH'], true)) {
                        for ($end = $this->close($at); !$from && ++$at < $end;) {
                            $this->places[$at] = true;
                        }
                        $at = $end;
                    }
                    break;
                default:
                    do {
                        $at += ($this->tokens[$at + 1] ?? null) === 'ROW' ? 2 : 1;
                        $at = ($this->tokens[$at] ?? null) === '(' ? $this->row($at) : $at - 1;
                    } while (($this->tokens[++$at] ?? null) === ',');
                    $at--;
            }
        }
    }

    /** `(value, …)` at `$at`; the index of its `)`. */
    // @implements COL-8-2
    private function row(int $at): int
    {
        do {
            $this->value($at + 1);
            $at = $this->past($at + 1, [',']);
        } while (($this->tokens[$at] ?? null) === ',');
        return $at;
    }

    /** `column = value, …` from `$at`; the index just past it. */
    // @implements COL-8-2
    private function assignments(int $at): int
    {
        do {
            $at = $this->past($at, ['=', ...self::CLAUSES]);
            if (($this->tokens[$at] ?? null) !== '=') {
                return $at;
            }
            $this->places[$this->tokens[$at - 1] === ':' ? $at - 2 : $at - 1] = true;
            $this->value($at + 1);
            $at = $this->past($at + 1, [',', ...self::CLAUSES]);
        } while (($this->tokens[$at++] ?? null) === ',');
        return $at - 1;
    }

    /** The columns of a SELECT from `$at`; the index just past them. */
    // @implements COL-8-2
    private function columns(int $at): int
    {
        while (in_array($this->tokens[$at] ?? null, self::MODIFIERS, true)) {
            $at++;
        }
        do {
            $this->value($at);
            $at = $this->past($at, [',', ...self::CLAUSES]);
        } while (($this->tokens[$at++] ?? null) === ',');
        return $at - 1;
    }

    /** The value that begins at `$at` is written when it is a `?` by itself, or an expression that gives one as it is. */
    // @implements COL-8-2
    private function value(int $at): void
    {
        $token = $this->tokens[$at] ?? null;
        if (isset($this->runs[$at])) {
            $this->run($at);
        } elseif ($token === '+') {
            $this->value($at + 1);
        } elseif ($token === 'CASE') {
            $results = [];
            for ($depth = 1; $depth > 0 && ($token = $this->tokens[++$at] ?? null) !== null;) {
                $depth += $token === 'CASE' ? 1 : ($token === 'END' ? -1 : 0);
                if ($token === '(') {
                    $at = $this->close($at);
                } elseif ($depth === 1 && ($token === 'THEN' || $token === 'ELSE')) {
                    $results[] = $at + 1;
                }
            }
            $this->ends($at + 1) && array_map($this->value(...), $results);
        } elseif ($token === '(') {
            if ($this->ends($this->close($at) + 1)) {
                ($this->tokens[$at + 1] ?? null) === 'SELECT' ? $this->columns($at + 2) : $this->value($at + 1);
            }
        } elseif (($this->tokens[$at + 1] ?? null) !== '(') {
            $this->named($at);
        } elseif ($this->ends($this->close($at + 1) + 1)) {
            $this->given($token, $at + 1);
        }
    }

    /** What the function `$name` gives as it is, of the arguments in the parentheses at `$at`. */
    // @implements COL-8-2
    private function given(string $name, int $at): void
    {
        switch ($name) {
            case 'COALESCE':
            case 'IFNULL':
                $this->row($at);
                break;
            case 'IF': // the first is a condition
                isset($this->runs[$at + 1]) && $this->run($at + 1, 1);
                $comma = $this->past($at + 1, [',']);
                ($this->tokens[$comma] ?? null) === ',' && $this->row($comma);
                break;
            case 'NULLIF': // compares the two
                array_slice($this->tokens, $at + 2, 3) === [',', 'NULL', ')'] && $this->value($at + 1);
                break;
            case 'MAX': // of a column it compares the rows
            case 'MIN':
            case 'ANY_VALUE':
                isset($this->runs[$at + 1]) && $this->run($at + 1);
                break;
            case 'VALUES': // `VALUES(w)`, what the row was to have
                $this->value($at + 1);
                break;
        }
    }

    /** A value that is the name of a column by itself, `w` or `v.w`: it is written as it is, under no other name. */
    // @implements COL-8-2
    private function named(int $at): void
    {
        for (; ($this->tokens[$at + 1] ?? null) === '.'; $at += 2);
        $next = $this->tokens[$at + 1] ?? ')';
        if ($this->places !== null && (in_array($next, [',', ')', ';', 'WHEN', 'ELSE', 'END'], true) || in_array($next, self::CLAUSES, true))) {
            $this->places[$at] = true;
        }
    }

    /**
     * What a column of a derived table or a CTE holds is written as it is when its name is nowhere but at the {@see $places}.
     * A name that is anywhere else may be compared, by itself or under another name.
     */
    // @implements COL-8-2
    private function tables(): void
    {
        [$written, $places] = [$this->written, $this->places];
        $this->places = null;
        $tables = [];
        foreach ($this->tokens as $at => $token) {
            if ($this->isUnnamed($at)) {
                $tables = [];
                break;
            }
            if ($token === '(' && ($this->tokens[$at + 1] ?? null) === 'SELECT' && ($names = $this->names($at)) !== null) {
                $rows = $this->rows($at + 1);
                if ($rows === null) {
                    $tables = [];
                    break;
                }
                $names = $names === [] ? array_column($rows[0], 1) : $names;
                foreach ($names as $name) {
                    $name !== null && $places[$name] = true;
                }
                $tables[] = [$names, $rows];
            }
        }
        $elsewhere = []; // the names that are at another place
        foreach ($tables === [] ? [] : $this->tokens as $at => $token) {
            if (!isset($places[$at])) {
                $elsewhere[self::name($token)] = true;
            }
        }
        $this->written = $written;
        foreach ($tables as [$names, $rows]) {
            foreach ($rows as $row) {
                foreach (count($row) === count($names) ? $row : [] as $i => [$numbers]) {
                    if ($numbers !== [] && $names[$i] !== null && !isset($elsewhere[$name = self::name($this->tokens[$names[$i]])]) && preg_match('/[\x80-\xff]/', $name) === 0) {
                        array_push($this->written, ...$numbers);
                    }
                }
            }
        }
    }

    /** Whether the token at `$at` compares, or gives on, columns the statement does not name. */
    // @implements COL-8-2
    private function isUnnamed(int $at): bool
    {
        switch ($this->tokens[$at]) {
            case 'NATURAL':
            case 'TABLE': // `code IN (TABLE v)`
                return true;
            case '*':
                $before = $this->tokens[$at - 1] ?? null;
                return $before === '.' || (($before === 'SELECT' || in_array($before, self::MODIFIERS, true)) && ($this->tokens[$at - 3] ?? null) !== 'EXISTS');
            case 'BY': // `ORDER BY a, 1`
                do {
                    if (ctype_digit($this->tokens[$at + 1] ?? '')) {
                        return true;
                    }
                    $at = $this->past($at + 1, [',', ...self::CLAUSES]);
                } while (($this->tokens[$at] ?? null) === ',');
        }
        return false;
    }

    /** Whether the `,` at `$at` is one between tables. */
    // @implements COL-8-2
    private function isOfTables(int $at): bool
    {
        for ($depth = 0; --$at >= 0;) {
            $token = $this->tokens[$at];
            $depth += $token === ')' ? 1 : ($token === '(' ? -1 : 0);
            if ($depth < 0 || ($depth === 0 && in_array($token, ['FROM', 'UPDATE', 'SELECT', 'SET', 'WHERE', 'BY', 'HAVING', 'VALUES'], true))) {
                return $token === 'FROM' || $token === 'UPDATE';
            }
        }
        return false;
    }

    /**
     * The tokens that name the columns of the table the `(` at `$at` opens, `v (a, b)`: none when its SELECT does. Null for
     * parentheses that are no table.
     *
     * @return list<int>|null
     */
    // @implements COL-8-2
    private function names(int $at): ?array
    {
        $before = $this->tokens[$at - 1] ?? null;
        if ($before === 'AS') {
            for ($end = $open = $at - 2; ($this->tokens[$end] ?? null) === ')' && $this->tokens[$open] !== '('; $open--); // `v (a, b) AS (`
        } elseif (in_array($before, ['FROM', 'JOIN', 'STRAIGHT_JOIN', 'LATERAL'], true) || ($before === ',' && $this->isOfTables($at - 1))) {
            $open = $this->close($at) + 1;
            $open += ($this->tokens[$open] ?? null) === 'AS' ? 1 : 0;
            if (preg_match('/^[\w`"]/', $this->tokens[$open] ?? '') !== 1 || in_array($this->tokens[$open], [...self::CLAUSES, ...self::OPERATORS], true)) {
                return null; // of a list, or a value
            }
            $end = ($this->tokens[++$open] ?? null) === '(' ? $this->close($open) : $open;
        } else {
            return null;
        }
        return array_values(array_filter($open < $end ? range($open + 1, $end - 1) : [], fn (int $i): bool => $this->tokens[$i] !== ','));
    }

    /**
     * The columns of each SELECT of a table, from the first one at `$at`: the parameters each is as it is, and the token that
     * names it, null where it has no name of its own. Null for a table that cannot be told.
     *
     * @return non-empty-list<list<array{list<int>, int|null}>>|null
     */
    // @implements COL-8-2
    private function rows(int $at): ?array
    {
        $rows = [];
        do {
            for ($at++; in_array($this->tokens[$at] ?? null, self::MODIFIERS, true); $at++);
            $row = [];
            do {
                $this->written = [];
                $this->value($at);
                $next = $this->past($at, [',', ...self::CLAUSES]);
                $others = array_slice($this->runs[$at] ?? [], 0, -1);
                foreach ($others as $number) {
                    $row[] = [[$number], null];
                }
                $before = $next - 2; // `? AS w`, `? w`, `NULLIF(?, NULL) w`
                $isNamed = $before >= $at && (isset($this->runs[$before]) || in_array($this->tokens[$before], ['AS', ')'], true)) && preg_match('/^[\w`"]/', $this->tokens[$next - 1]) === 1;
                $row[] = [array_slice($this->written, count($others)), $isNamed ? $next - 1 : null];
                $at = $next;
            } while (($this->tokens[$at++] ?? null) === ',');
            $rows[] = $row;
            $at = $this->past($at - 1, ['UNION', 'EXCEPT', 'INTERSECT']);
            if (($this->tokens[$at] ?? ')') === ')') {
                return $rows;
            }
            $union = $this->tokens[$at] === 'UNION';
            $at += in_array($this->tokens[$at + 1] ?? null, ['ALL', 'DISTINCT'], true) ? 2 : 1;
        } while ($union && ($this->tokens[$at] ?? null) === 'SELECT');
        return null; // compares its rows, or has them in another form
    }

    /** A name as it is compared with another: quoted or not. */
    // @implements COL-8-2
    private static function name(string $token): string
    {
        return ltrim($token, '`"');
    }

    /** Of the run at `$at`, past the first `$skip`: each is a value by itself, the last one if it ends there. */
    // @implements COL-8-2
    private function run(int $at, int $skip = 0): void
    {
        $run = $this->ends($at + 1) ? $this->runs[$at] : array_slice($this->runs[$at], 0, -1);
        array_push($this->written, ...array_slice($run, $skip));
    }

    /** Does the value before `$at` end there? */
    // @implements COL-8-2
    private function ends(int $at): bool
    {
        $next = $this->tokens[$at] ?? ')';
        return in_array($next, [',', ')', ';', "'"], true) || (preg_match('/^[\w`"]/', $next) === 1 && !in_array($next, self::OPERATORS, true));
    }

    /**
     * The index of the first of `$tokens` from `$at` on that is not in parentheses, of the `)` of those `$at` is in, or past
     * the last token.
     *
     * @param list<string> $tokens
     */
    // @implements COL-8-2
    private function past(int $at, array $tokens): int
    {
        for (; ($token = $this->tokens[$at] ?? null) !== null && $token !== ')' && !in_array($token, $tokens, true); $at++) {
            if ($token === '(') {
                $at = $this->close($at);
            }
        }
        return $at;
    }

    /** The index of the `)` of the `(` at `$at`, or past the last token. */
    // @implements COL-8-2
    private function close(int $at): int
    {
        for ($depth = 0; ($token = $this->tokens[$at] ?? null) !== null; $at++) {
            $depth += $token === '(' ? 1 : ($token === ')' ? -1 : 0);
            if ($depth === 0) {
                break;
            }
        }
        return $at;
    }
}
