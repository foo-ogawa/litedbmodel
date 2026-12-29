<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * litedbmodel v2 SCP — the render-layer placeholder resolution (PHP, spec §8).
 *
 * The self-built `SqlBundle`/`ReadGraph` execution was deleted (#227): the only execution path is the
 * bc-generated `php-native` module calling the leaf transport ({@see Leaves::withTransport()}). What remains
 * here are the final render-layer helpers the leaf transport (`{@see Leaves}::executeSQL`) — and the
 * conformance runner's expected-value encoder — apply once a statement's SQL text AND its bound params
 * are final: resolve each deferred PG array-cast token from the array that fills it, encode a PG array
 * literal PDO can bind, and rewrite `?` → the dialect placeholder form (`$N` for Postgres).
 */
final class StaticBundle
{
    // ── Dialect placeholder render (port of handler.ts renderPlaceholders) ──────

    /**
     * Render each placeholder `?` ({@see nextPlaceholder()}) → the dialect placeholder form: PG `$N`,
     * MySQL/SQLite keep `?`.
     */
    public static function renderPlaceholders(string $sql, string $dialectName): string
    {
        if ($dialectName !== 'postgres') {
            return $sql;
        }
        $out = '';
        $start = 0;
        for ($n = 1; ($at = self::nextPlaceholder($sql, $start)) !== null; $n++) {
            $out .= substr($sql, $start, $at - $start) . '$' . $n;
            $start = $at + 1;
        }
        return $out . substr($sql, $start);
    }

    /**
     * The index of the first placeholder `?` of $sql at or after $from (0, or just past the previous
     * placeholder), or null — the ONE reading of which `?` is a placeholder and which is text
     * ({@see textEnd()}). Port of the TS replacePlaceholders; conformance/vectors/placeholders.tsv holds
     * what the runtimes agree on.
     */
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
     * The inverse of the PostgreSQL render: each numbered placeholder `$N` of $sql → `?`. A `$1` inside a
     * text ({@see textEnd()}) or an identifier is not one.
     */
    public static function positionalPlaceholders(string $sql): string
    {
        $out = '';
        $start = 0;
        $len = strlen($sql);
        for ($i = 0; ($i += strcspn($sql, '\'"`-/$', $i)) < $len;) {
            $digits = $sql[$i] === '$' && !self::isWordAt($sql, $i - 1) ? strspn($sql, '0123456789', $i + 1) : 0;
            if ($digits === 0) {
                $i = self::textEnd($sql, $i);
                continue;
            }
            $out .= substr($sql, $start, $i - $start) . '?';
            $start = $i += 1 + $digits;
        }
        return $out . substr($sql, $start);
    }

    /**
     * The index just past the text the character at $i opens: a string, an escape string (`E'…'`), a quoted
     * name (`"…"`, `` `…` ``), a line or block comment or a dollar-quoted string (`$tag$ … $tag$`). An
     * opener that is never closed is an ordinary character: the scan resumes after it.
     */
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
    private static function endAfter(string $sql, int $from, string $closer): ?int
    {
        $at = strpos($sql, $closer, $from);
        return $at === false ? null : $at + strlen($closer);
    }

    private const WORD = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_$';

    /** Whether the character at $i continues an SQL identifier: an `E` or a `$` right after one opens nothing. */
    private static function isWordAt(string $sql, int $i): bool
    {
        return $i >= 0 && strspn($sql, self::WORD, $i, 1) === 1;
    }

    /**
     * The shortest digits that read back as the float. A cast to string keeps 14 of them, the `precision` of PHP.
     */
    public static function floatText(float $v): string
    {
        return is_finite($v) ? sprintf('%.*H', -1, $v) : (string) $v;
    }

    /**
     * The params of a statement as PDO is to send them. It sends each as its text, which is short of digits for a float
     * and empty for `false`.
     *
     * @param array<array-key, mixed> $params
     * @return list<mixed>
     */
    public static function pdoValues(array $params): array
    {
        $values = array_values($params);
        foreach ($values as $i => $v) {
            if (is_float($v)) {
                $text = self::floatText($v);
                // Past 2^53, SQLite compares the digits of a whole number as an integer, which the float is not equal to.
                $values[$i] = abs($v) >= 2 ** 53 && ctype_digit(ltrim($text, '-')) ? $text . '.0' : $text;
            } elseif ($v === false) {
                $values[$i] = 0;
            }
        }
        return $values;
    }

    /**
     * Encode a flat scalar array to the Postgres array-literal text form (`{1,3}` /
     * `{"a","b"}`) PDO can bind to a single `= ANY($1)` placeholder. Elements are quoted +
     * escaped so text/uuid values (and empty `{}`) round-trip; PG coerces each element to the
     * column's element type. Mirrors the JS pg driver's array serialization.
     *
     * @param list<mixed> $arr
     */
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

    // ── Deferred PG array-cast resolution (#46 — mirrors compile-relation.ts) ────

    /** The DEFERRED PG array-cast placeholder, resolved at render from the bound array. */
    private const PG_ARRAY_CAST_TOKEN = '@@PG_ARRAY_CAST@@';

    /**
     * Port of the ORIGINAL inferPgArrayType (v1 LazyRelation): the element type inferred from the
     * sample values (no sqlCast at this schema-less surface). PHP has no bool/int subclass trap.
     *
     * @param list<mixed> $values
     */
    private static function inferPgArrayType(array $values): string
    {
        if (count($values) === 0) {
            return 'text[]';
        }
        $sample = $values[0];
        if (is_bool($sample)) {
            return 'boolean[]';
        }
        if (is_int($sample)) {
            return 'bigint[]';
        }
        if (is_float($sample)) {
            return 'numeric[]';
        }
        return 'text[]';
    }

    /**
     * Resolve the FIRST unresolved cast token to the element type inferred from $values (mirrors TS
     * resolvePgArrayCast). SQL with no token is unchanged.
     *
     * @param list<mixed> $values
     */
    public static function resolvePgArrayCast(string $sql, array $values): string
    {
        $at = strpos($sql, self::PG_ARRAY_CAST_TOKEN);
        if ($at === false) {
            return $sql;
        }
        return substr($sql, 0, $at) . self::inferPgArrayType($values)
            . substr($sql, $at + strlen(self::PG_ARRAY_CAST_TOKEN));
    }
}
