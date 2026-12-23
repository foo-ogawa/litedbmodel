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
     * The inverse of the PostgreSQL render, in the form PDO binds: each numbered placeholder `$N` of $sql → `?`. A
     * `$1` inside a text ({@see textEnd()}) or an identifier is not one. $numbers receives the N's in the order of the
     * `?`s, or null when they are 1, 2, 3 … as every rendered statement has them.
     *
     * PDO looks for `?` with a reading of its own, so a text it would misread is written as an escape string
     * (`E'…'`), which it reads as the server does: a dollar-quoted string, and before PHP 8.4, where PDO takes the `\`
     * of `'\'` for an escape of the quote, that one.
     *
     * @param list<int>|null $numbers
     */
    public static function positionalPlaceholders(string $sql, ?array &$numbers = null): string
    {
        $out = '';
        $start = 0;
        $len = strlen($sql);
        $numbers = [];
        for ($i = 0; ($i += strcspn($sql, '\'"`-/$', $i)) < $len;) {
            $digits = $sql[$i] === '$' && !self::isWordAt($sql, $i - 1) ? strspn($sql, '0123456789', $i + 1) : 0;
            if ($digits > 0) {
                $end = $i + 1 + $digits;
                $numbers[] = (int) substr($sql, $i + 1, $digits);
                $text = '?';
            } else {
                $end = self::textEnd($sql, $i);
                $text = null;
                if ($sql[$i] === '$' && $end > $i + 1) {
                    $tag = strpos($sql, '$', $i + 1) + 1 - $i;
                    $text = "E'" . strtr(substr($sql, $i + $tag, $end - $i - 2 * $tag), ['\\' => '\\\\', "'" => "''"]) . "'";
                } elseif ($sql[$i] === "'" && \PHP_VERSION_ID < 80400) {
                    $text = self::escapeString($sql, $i, $end);
                }
            }
            if ($text !== null) {
                $out .= substr($sql, $start, $i - $start) . $text;
                $start = $end;
            }
            $i = $end;
        }
        foreach ($numbers as $i => $number) {
            if ($number !== $i + 1) {
                return $out . substr($sql, $start);
            }
        }
        $numbers = null;
        return $out . substr($sql, $start);
    }

    /** How many values $sql takes on SQLite, whose `?` is the parameter after the highest so far, and `?N` the Nth. */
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
     * The string at $i as an escape string, when a `\` stands before one of its quotes; $end becomes the end of the
     * whole string, past its `''`. Null for any other string, and for one with a prefix (`E'…'`, `U&'…'`).
     */
    private static function escapeString(string $sql, int $i, int &$end): ?string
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
            } elseif (is_int($e) || is_float($e)) {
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
     * An EMPTY list tells no type, and a guessed `text[]` does not compare with a non-text column, so
     * `= ANY(?)` is left uncast: PostgreSQL then types the param from the column.
     *
     * @param list<mixed> $values
     */
    public static function resolvePgArrayCast(string $sql, array $values): string
    {
        $at = strpos($sql, self::PG_ARRAY_CAST_TOKEN);
        if ($at === false) {
            return $sql;
        }
        [$head, $after] = [substr($sql, 0, $at), substr($sql, $at + strlen(self::PG_ARRAY_CAST_TOKEN))];
        if ($values === [] && str_ends_with($head, 'ANY(?::')) {
            return substr($head, 0, -2) . $after;
        }
        return $head . self::inferPgArrayType($values) . $after;
    }
}
