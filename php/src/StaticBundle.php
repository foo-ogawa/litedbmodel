<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * litedbmodel v2 SCP — the render-layer placeholder resolution (PHP).
 *
 * The execution path is the bc-generated `php-native` module calling the leaf transport ({@see Leaves::withTransport()}).
 * Here are the final render-layer helpers the leaf transport (`{@see Leaves}::executeSQL`) — and the
 * conformance runner's expected-value encoder — apply once a statement's SQL text AND its bound params
 * are final: encode a PG array literal PDO can bind, and rewrite `?` → the dialect placeholder form (`$N` for Postgres).
 *
 * @internal
 */
// @implements SQL-1, SQL-2
final class StaticBundle
{
    // ── Dialect placeholder render (port of handler.ts renderPlaceholders) ──────

    /**
     * Render each placeholder `?` ({@see nextPlaceholder()}) → the dialect placeholder form: PG `$N`,
     * MySQL/SQLite keep `?`.
     */
    // @implements SQL-1
    public static function renderPlaceholders(string $sql, string $dialectName): string
    {
        if ($dialectName !== 'postgres') {
            return $sql;
        }
        /** @var array<string, string> $rendered the texts already rendered: a program has few */
        static $rendered = [];
        if (isset($rendered[$sql])) {
            return $rendered[$sql];
        }
        $out = '';
        $start = 0;
        for ($n = 1; ($at = self::nextPlaceholder($sql, $start)) !== null; $n++) {
            $out .= substr($sql, $start, $at - $start) . '$' . $n;
            $start = $at + 1;
        }
        if (count($rendered) >= 1024) {
            $rendered = [];
        }
        return $rendered[$sql] = $out . substr($sql, $start);
    }

    /**
     * MySQL reads a list compared with a DECIMAL column as a JSON_TABLE of DECIMAL(65,s), where s is the most digits one of
     * its values has after the point. The generated code writes this type and starts a statement that has one with the mark.
     */
    // @implements SQL-2, COL-3
    public const DECIMAL_LIST = 'DECIMAL(65,s)';
    public const DECIMAL_MARK = '/*d*/';

    /**
     * MySQL takes a list as one `?` for each of its values. The generated code writes the part of a statement that is said once
     * for each value between LIST_START and LIST_END, where each `?` takes a list, and starts such a statement with LIST_MARK.
     */
    // @implements SQL-2
    public const LIST_MARK = '/*v*/';
    public const LIST_START = '/*[*/';
    public const LIST_END = '/*]*/';

    /** In such a part, the number of the value from 1; and how a time is read. */
    // @implements SQL-2, REL-1, COND-14
    private const VALUE_NUMBER = '/*n*/';
    private const TIME = ' AS DATETIME(6))';
    /**
     * In such a part, that the nulls of its list are left out, unless it has nothing else; and the part that is NULL where its
     * list has a null, and FALSE where it has none.
     */
    // @implements SQL-2, COND-10
    private const NULLS_LEFT_OUT = '/*0*/';
    private const HAS_NULL = '/*1*/?';
    /**
     * In such a part, that its list is NULL where it is not one of several values with a time of no day (10:11:12); and the part that
     * is FALSE where its list is such a one, and TRUE where it is none.
     */
    // @implements SQL-2, COND-10
    private const TIMES_OF_DAY = '/*3*/';
    private const NO_TIMES_OF_DAY = '/*3*/?';
    /** The values of a list for a column of times, where each is a time of no day (10:11:12): the column is one of these. */
    // @implements SQL-2, COND-14
    private const OF_DAY = 'SELECT v FROM JSON_TABLE(JSON_ARRAY(%s), \'$[*]\' COLUMNS(v TIME(6) PATH \'$\')) _lm_times';
    /** The values of a list with a time of no day (10:11:12). */
    // @implements SQL-2, COND-10
    private const TIMES = 'SELECT JSON_UNQUOTE(v) FROM JSON_TABLE(JSON_ARRAY(%s), \'$[*]\' COLUMNS(v JSON PATH \'$\')) _lm_times';

    /**
     * How a value of a DECIMAL column is read, whose scale is written for each, and in most of them; and a number no such column
     * holds: one more digit after the point than a column has.
     */
    // @implements SQL-2, COL-3
    private const DECIMAL = 'CAST(? AS DECIMAL(65,s))';
    private const DECIMAL_COMMON = 'CAST(? AS DECIMAL(65,30))';
    private const NO_DECIMAL = '0.0000000000000000000000000000001';

    /**
     * $sql with each part written as many times as its lists are long, and their values as its params, in the order of the
     * text. The lists of one part are of one length: a list for each column of a key. An empty list, and one that was left out,
     * is one NULL, which no row is equal to. One time alone is written twice: with an index MySQL finds by `= ?` the rows of a time
     * with fewer decimals. A statement without the mark is as it was.
     *
     * @param list<mixed> $params
     * @return array{0: string, 1: list<mixed>}
     */
    // @implements SQL-2, COND-10, COND-14
    public static function laidOut(string $sql, array $params): array
    {
        if (!str_starts_with($sql, self::LIST_MARK)) {
            return [$sql, $params];
        }
        $text = '';
        $bound = [];
        $n = 0;
        foreach (explode(self::LIST_START, substr($sql, strlen(self::LIST_MARK))) as $i => $rest) {
            if ($i > 0) {
                [$part, $rest] = explode(self::LIST_END, $rest);
                $width = substr_count($part, '?');
                $lists = array_map(static fn (?array $values): array => $values ?: [null], array_slice($params, $n, $width));
                $n += $width;
                $holds = !str_contains($part, self::TIMES_OF_DAY) || self::isOfTimes($lists[0]);
                if (in_array($part, [self::HAS_NULL, self::NO_TIMES_OF_DAY], true)) {
                    $isNull = in_array(null, $lists[0], true) ? 'NULL' : 'FALSE';
                    $text .= $part === self::HAS_NULL ? $isNull : ($holds ? 'FALSE' : 'TRUE');
                    [$part, $lists, $holds] = ['', [[]], true];
                }
                $part = str_replace(self::TIMES_OF_DAY, '', $part);
                $lists = $holds ? $lists : [[null]];
                if (str_contains($part, self::NULLS_LEFT_OUT)) {
                    $part = str_replace(self::NULLS_LEFT_OUT, '', $part);
                    $lists = array_map(static fn (array $values): array => array_values(array_filter($values, static fn (mixed $v): bool => $v !== null)) ?: [null], $lists);
                }
                $ofDay = $part === 'CAST(?' . self::TIME && self::isOfTimes($lists[0], true);
                $part = $ofDay ? '?' : $part;
                $numbered = str_contains($part, self::VALUE_NUMBER);
                if (count($lists[0]) === 1 && $lists[0][0] !== null && !$numbered && str_contains($part, self::TIME)) {
                    $lists = array_map(static fn (array $values): array => [$values[0], $values[0]], $lists);
                }
                // A prepared statement compares the params of an IN with a TIME column as texts of six decimals, which are none of its texts.
                $times = !$ofDay && $part === '?' && self::isOfTimes($lists[0]);
                // The places of a value, each with the text before it.
                $places = str_contains($part, self::DECIMAL) ? preg_split('/(CAST\(\? AS DECIMAL\(65,s\)\)|\?)/', $part, -1, PREG_SPLIT_DELIM_CAPTURE) : null;
                $rows = [];
                foreach ($lists[0] as $r => $_) {
                    $row = $places;
                    foreach ($lists as $c => $list) {
                        if ($places !== null && $places[2 * $c + 1] === self::DECIMAL) {
                            $row[2 * $c + 1] = $place = self::decimalPlace($list[$r]);
                            if (!str_contains($place, '?')) {
                                continue;
                            }
                        }
                        $bound[] = $list[$r];
                    }
                    $written = $row === null ? $part : implode('', $row);
                    $rows[] = $numbered ? str_replace(self::VALUE_NUMBER, (string) ($r + 1), $written) : $written;
                }
                $values = implode(', ', $rows);
                $text .= $ofDay ? sprintf(self::OF_DAY, $values) : ($times ? sprintf(self::TIMES, $values) : $values);
            }
            $text .= $rest;
            for ($at = self::nextPlaceholder($rest, 0); $at !== null; $at = self::nextPlaceholder($rest, $at + 1)) {
                $bound[] = $params[$n++];
            }
        }
        return [$text, $bound];
    }

    /**
     * Is $list one of several values, and does a text of it start as a time of no day does (10:11:12)? With $all: do all its values, of
     * which there may be one?
     *
     * @param list<mixed> $list
     */
    // @implements SQL-2, COND-10
    private static function isOfTimes(array $list, bool $all = false): bool
    {
        $times = preg_grep('/^\s*-?\d+:\d/', array_filter($list, is_string(...)));
        return $times !== [] && ($all ? count($times) === count(array_filter($list, static fn (mixed $v): bool => $v !== null)) : count($list) > 1);
    }

    /** What stands for $value, compared with a DECIMAL column: none of its digits is written in the statement. */
    // @implements SQL-2, COL-3
    private static function decimalPlace(mixed $value): string
    {
        if (!is_string($value)) {
            return self::DECIMAL_COMMON;
        }
        if (preg_match('/^\s*[+-]?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?\s*$/D', $value, $found) !== 1 || $found[1] . ($found[2] ?? '') === '') {
            return 'NULL'; // of a text that is no number it is not known whether a number is one
        }
        // An exponent of many digits is one of more digits than a column has, whatever they are.
        $moved = (int) substr($found[3] ?? '0', 0, 8);
        $whole = max(0, strlen(ltrim($found[1], '0')) + $moved);
        $fraction = max(0, strlen(rtrim($found[2] ?? '', '0')) - $moved);
        return match (true) {
            $whole <= 35 && $fraction <= 30 => self::DECIMAL_COMMON,
            $fraction > 30 || $whole + $fraction > 65 => self::NO_DECIMAL,
            default => "CAST(? AS DECIMAL(65,$fraction))",
        };
    }

    /**
     * $sql, a statement of generated code, where marked without the mark and with its scales written ({@see writeScales()}).
     *
     * @param list<mixed> $params
     */
    // @implements SQL-2, COL-3
    public static function scaled(string $sql, array $params): string
    {
        return str_starts_with($sql, self::DECIMAL_MARK) ? self::writeScales(substr($sql, strlen(self::DECIMAL_MARK)), $params) : $sql;
    }

    /**
     * $sql with the scale of each {@see DECIMAL_LIST} outside a text, from the values of the list the `?` before it takes
     * (the list, or its JSON), at the path that follows it (`$`, `$[n]` or `$.name`): 30 at most.
     *
     * @param list<mixed> $params
     */
    // @implements SQL-2, COL-3
    public static function writeScales(string $sql, array $params): string
    {
        [$out, $start, $param, $len] = ['', 0, -1, strlen($sql)];
        for ($i = 0; ($i += strcspn($sql, '?\'"`-/$D', $i)) < $len;) {
            if ($sql[$i] === '?') {
                [$param, $i] = [$param + 1, $i + 1];
            } elseif ($sql[$i] !== 'D') {
                $i = self::textEnd($sql, $i);
            } elseif (substr_compare($sql, self::DECIMAL_LIST, $i, strlen(self::DECIMAL_LIST)) !== 0) {
                $i++;
            } else {
                $path = explode("'", substr($sql, $i + strlen(self::DECIMAL_LIST)), 3)[1];
                $out .= substr($sql, $start, $i - $start) . 'DECIMAL(65,' . self::scaleOf($params[$param], $path) . ')';
                $start = $i += strlen(self::DECIMAL_LIST);
            }
        }
        return $out . substr($sql, $start);
    }

    /** The most digits after the point of the values at $path of $list, a list or its JSON: 30 at most. */
    // @implements SQL-2, COL-3
    private static function scaleOf(mixed $list, string $path): int
    {
        $values = is_string($list) ? json_decode($list, true, 512, JSON_BIGINT_AS_STRING | JSON_THROW_ON_ERROR) : $list;
        $at = str_starts_with($path, '$[') ? (int) substr($path, 2, -1) : (str_starts_with($path, '$.') ? substr($path, 2) : null);
        $scale = 0;
        foreach ((array) $values as $value) {
            if ($at !== null) {
                $value = is_object($value) ? ($value->{$at} ?? null) : ($value[$at] ?? null);
            }
            // A string without an exponent is counted in place: a preg_match for each value of a long list costs.
            if (is_string($value) && strpbrk($value, 'eE') === false) {
                if (($point = strpos($value, '.')) !== false) {
                    $scale = max($scale, strlen(rtrim($value, '0')) - $point - 1);
                }
            } elseif ($value !== null && !is_int($value) && !is_bool($value)) {
                preg_match('/^\s*[+-]?\d*(?:\.(\d*))?(?:[eE]([+-]?\d+))?/', is_float($value) ? json_encode($value) : (string) $value, $m);
                $scale = max($scale, strlen(rtrim($m[1] ?? '', '0')) - (int) ($m[2] ?? 0));
            }
        }
        return min($scale, 30);
    }

    /**
     * The index of the first placeholder `?` of $sql at or after $from (0, or just past the previous
     * placeholder), or null — the ONE reading of which `?` is a placeholder and which is text
     * ({@see textEnd()}). Port of the TS replacePlaceholders; conformance/vectors/placeholders.tsv holds
     * what the runtimes agree on.
     */
    // @implements SQL-1
    public static function nextPlaceholder(string $sql, int $from): ?int
    {
        $len = strlen($sql);
        for ($i = $from; ($i += strcspn($sql, '?\'"`-/$', $i)) < $len; $i = self::textEnd($sql, $i)) {
            if ($sql[$i] === '?') {
                return $i;
            }
        }
        return null;
    }

    /**
     * The inverse of the PostgreSQL render, in the form PDO binds: each numbered placeholder `$N` of $sql → `?`. A
     * `$1` inside a text ({@see textEnd()}) or an identifier is not one. $numbers receives the N's in the order of the
     * `?`s, or null when they are 1, 2, 3 … as every rendered statement has them.
     *
     * A dollar-quoted string, and before PHP 8.4 a string with `\` before a quote, is written as an escape string
     * (`E'…'`), which PDO and the server read as the same text.
     *
     * @param list<int>|null $numbers
     */
    // @implements SQL-1, SQL-1-1
    public static function positionalPlaceholders(string $sql, ?array &$numbers = null): string
    {
        $out = '';
        $start = 0;
        $len = strlen($sql);
        $numbers = [];
        $inOrder = true;
        for ($i = 0; ($i += strcspn($sql, '\'"`-/$', $i)) < $len;) {
            $digits = $sql[$i] === '$' && !self::isWordAt($sql, $i - 1) ? strspn($sql, '0123456789', $i + 1) : 0;
            if ($digits > 0) {
                $numbers[] = $number = (int) substr($sql, $i + 1, $digits);
                $inOrder = $inOrder && $number === count($numbers);
                $end = $i + 1 + $digits;
                $text = '?';
            } else {
                $end = self::textEnd($sql, $i);
                $text = null;
                if ($sql[$i] === '$' && $end > $i + 1) {
                    $text = self::dollarAsEscapeString($sql, $i, $end);
                } elseif ($sql[$i] === "'" && \PHP_VERSION_ID < 80400) {
                    $text = self::quotedAsEscapeString($sql, $i, $end);
                }
            }
            if ($text !== null) {
                $out .= substr($sql, $start, $i - $start) . $text;
                $start = $end;
            }
            $i = $end;
        }
        if ($inOrder) {
            $numbers = null;
        }
        return $out . substr($sql, $start);
    }

    /**
     * The dollar-quoted string from $i to $end as an escape string, when it holds a quote, `?`, `:`, `-` or `/`;
     * null otherwise.
     */
    // @implements SQL-1
    private static function dollarAsEscapeString(string $sql, int $i, int $end): ?string
    {
        $tag = (int) strpos($sql, '$', $i + 1) + 1 - $i;
        $content = substr($sql, $i + $tag, $end - $i - 2 * $tag);
        return strpbrk($content, "?:'\"-/") === false ? null : "E'" . strtr($content, ['\\' => '\\\\', "'" => "''"]) . "'";
    }

    /**
     * The string at $i as an escape string, when a `\` stands before one of its quotes; $end becomes the end of the
     * whole string, past its `''`. Null for any other string, and for one with a prefix (`E'…'`, `U&'…'`).
     */
    // @implements SQL-1
    private static function quotedAsEscapeString(string $sql, int $i, int &$end): ?string
    {
        if (self::isWordAt($sql, $i - 1) || ($i > 0 && $sql[$i - 1] === '&') || $end === $i + 1) {
            return null;
        }
        $close = $end;
        while (($sql[$close] ?? '') === "'" && ($next = self::endAfter($sql, $close + 1, "'")) !== null) {
            $close = $next;
        }
        $text = substr($sql, $i, $close - $i);
        if (preg_match("/(?<!\\\\)(?:\\\\\\\\)*\\\\'/", $text) !== 1) {
            return null;
        }
        $end = $close;
        return 'E' . str_replace('\\', '\\\\', $text);
    }

    /** How many values $sql takes on SQLite, whose `?` is the parameter after the highest so far, and `?N` the Nth. */
    // @implements CONF-13
    public static function sqliteParameterCount(string $sql): int
    {
        $count = 0;
        for ($i = 0; ($at = self::nextPlaceholder($sql, $i)) !== null; $i = $at + 1 + $digits) {
            $digits = strspn($sql, '0123456789', $at + 1);
            $count = $digits === 0 ? $count + 1 : max($count, (int) substr($sql, $at + 1, $digits));
        }
        return $count;
    }

    /**
     * $sql, with the parameters of the numbers $reals read as REAL on SQLite: PDO binds a float as its text.
     *
     * @param list<int> $reals
     */
    // @implements SQL-2
    public static function sqliteReals(string $sql, array $reals): string
    {
        $out = '';
        $count = 0;
        for ($i = 0; ($at = self::nextPlaceholder($sql, $i)) !== null; $i = $end) {
            $digits = strspn($sql, '0123456789', $at + 1);
            $number = $digits === 0 ? $count + 1 : (int) substr($sql, $at + 1, $digits);
            $count = max($count, $number);
            $end = $at + 1 + $digits;
            $placeholder = substr($sql, $at, $end - $at);
            $out .= substr($sql, $i, $at - $i) . (in_array($number, $reals, true) ? "({$placeholder} + 0.0)" : $placeholder);
        }
        return $out . substr($sql, $i);
    }

    /**
     * The index just past the text the character at $i opens: a string, an escape string (`E'…'`), a quoted
     * name (`"…"`, `` `…` ``), a line or block comment or a dollar-quoted string (`$tag$ … $tag$`). An
     * opener that is never closed is an ordinary character: the scan resumes after it.
     */
    // @implements SQL-1
    private static function textEnd(string $sql, int $i): int
    {
        $end = null;
        switch ($sql[$i]) {
            case "'":
                if ($i > 0 && ($sql[$i - 1] === 'E' || $sql[$i - 1] === 'e') && !self::isWordAt($sql, $i - 2)) {
                    $end = self::escapeStringEnd($sql, $i + 1);
                }
                $end ??= self::endAfter($sql, $i + 1, "'");
                break;
            case '"':
            case '`':
                $end = self::endAfter($sql, $i + 1, $sql[$i]);
                break;
            case '-':
                if (substr_compare($sql, '--', $i, 2) === 0) {
                    return $i + strcspn($sql, "\n", $i);
                }
                break;
            case '/':
                if (substr_compare($sql, '/*', $i, 2) === 0) {
                    $end = self::endAfter($sql, $i + 2, '*/');
                }
                break;
            case '$':
                if (!self::isWordAt($sql, $i - 1) && preg_match('/\G\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/', $sql, $tag, 0, $i) === 1) {
                    $end = self::endAfter($sql, $i + strlen($tag[0]), $tag[0]);
                }
                break;
        }
        return $end ?? $i + 1;
    }

    /**
     * The index just past the `'` that closes the escape string whose content starts at $i, or null: `\`
     * escapes the next character and `''` continues the string (unless nothing closes it later, in which
     * case the last `''` holds the closing `'`).
     */
    // @implements SQL-1
    private static function escapeStringEnd(string $sql, int $i): ?int
    {
        $end = null;
        $len = strlen($sql);
        while ($i < $len && ($i += strcspn($sql, "'\\", $i)) < $len) {
            if ($sql[$i] === '\\') {
                $i += 2;
            } elseif (($sql[$i + 1] ?? '') === "'") {
                $end = $i + 1;
                $i += 2;
            } else {
                return $i + 1;
            }
        }
        return $end;
    }

    /** The index just past the first $closer at or after $from, or null. */
    // @implements SQL-1
    private static function endAfter(string $sql, int $from, string $closer): ?int
    {
        $at = strpos($sql, $closer, $from);
        return $at === false ? null : $at + strlen($closer);
    }

    private const WORD = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_$';

    /** Whether the character at $i continues an SQL identifier: an `E` or a `$` right after one opens nothing. */
    // @implements SQL-1
    private static function isWordAt(string $sql, int $i): bool
    {
        return $i >= 0 && strspn($sql, self::WORD, $i, 1) === 1;
    }

    /**
     * The shortest digits that read back as the float, whatever `precision` and the locale are. A cast to string, which
     * is what PDO sends for one, keeps the 14 digits of `precision`.
     */
    // @implements SQL-2, COL-3
    public static function floatText(float $v): string
    {
        return is_finite($v) ? sprintf('%.*H', -1, $v) : (string) $v;
    }

    /**
     * Encode a flat scalar array to the Postgres array-literal text form (`{1,3}` /
     * `{"a","b"}`) PDO can bind to a single `= ANY($1)` placeholder. Elements are quoted +
     * escaped so text/uuid values (and empty `{}`) round-trip; PG coerces each element to the
     * column's element type. Mirrors the JS pg driver's array serialization.
     *
     * @param list<mixed> $arr
     */
    // @implements SQL-2, REL-1-1
    public static function pgArrayLiteral(array $arr): string
    {
        $parts = [];
        foreach ($arr as $e) {
            if ($e === null) {
                $parts[] = 'NULL';
            } elseif (is_bool($e)) {
                $parts[] = $e ? 't' : 'f';
            } elseif (is_float($e)) {
                $parts[] = self::floatText($e);
            } elseif (is_int($e)) {
                $parts[] = (string) $e;
            } else {
                // Quote + escape backslashes and double-quotes (PG array-literal escaping).
                $parts[] = '"' . str_replace(['\\', '"'], ['\\\\', '\\"'], (string) $e) . '"';
            }
        }
        return '{' . implode(',', $parts) . '}';
    }

    /**
     * The list a PostgreSQL array's text (`{1,NULL,"a b"}`) writes; an array of arrays nests.
     *
     * @return list<mixed>
     */
    // @implements GEN-12, SEC-4
    public static function pgArrayValue(string $text, string $element, string $column = ''): array
    {
        $at = 0;
        $list = function () use (&$list, &$at, $text, $element, $column): array {
            $items = [];
            for ($at++; ($c = $text[$at] ?? '') !== '}'; ) {
                if ($c === ',') {
                    $at++;
                } elseif ($c === '{') {
                    $items[] = $list();
                } elseif ($c === '"' && preg_match('/"((?:[^"\\\\]|\\\\.)*)"/As', $text, $m, 0, $at) === 1) {
                    $item = preg_replace('/\\\\(.)/s', '$1', $m[1]);
                    // A bytea of an array is its hex (`\x…`); as a bytea, its base64 text.
                    $items[] = $element === 'bytea' ? base64_encode((string) hex2bin(substr($item, 2))) : $item;
                    $at += strlen($m[0]);
                } elseif (($n = strcspn($text, ',}', $at)) > 0 && $c !== '"') {
                    $cell = substr($text, $at, $n);
                    $at += $n;
                    $items[] = match (true) {
                        $cell === 'NULL' => null,
                        in_array($element, ['int2', 'int4', 'int8'], true) => (int) $cell,
                        in_array($element, ['float4', 'float8'], true) => (float) $cell,
                        $element === 'bool' => $cell === 't',
                        default => $cell,
                    };
                } else {
                    throw new \UnexpectedValueException('scp pg driver: ' . ($column === '' ? '' : "column '{$column}': ") . "expected {$element} array, got a string of another form");
                }
            }
            $at++;
            return $items;
        };
        return $list();
    }
}
