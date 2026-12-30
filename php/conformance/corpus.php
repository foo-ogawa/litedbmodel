<?php

declare(strict_types=1);

/** How PHP calls a vector of the corpus, and compares what it gives: for `livedb_runner.php` and the tests. */

// ── canonical comparison ──────────────────────────────────────────────────────
//
// Two NUMERIC REPRESENTATIONS of one declared type are folded, and nothing else — a differing VALUE
// still compares unequal:
//   - {"$bigint": "N"} is how the TS reference encodes an `int` cell for JSON.
//   - an INTEGRAL float is the integer it denotes: an int32 column's declared read type IS bc
//     `float` (src/scp/coltype.ts — "an int32 column materializes to a JS number → bc float"), and
//     each language renders that ONE declared type in its own numeric model. 10.5 still differs
//     from 10.

// @implements GEN-2, GEN-15
function canonical(mixed $v): mixed
{
    if ($v instanceof \stdClass) {
        $props = get_object_vars($v);
        if (count($props) === 1 && array_key_exists('$bigint', $props) && is_string($props['$bigint'])) {
            return (int) $props['$bigint'];
        }
        $out = [];
        foreach ($props as $k => $val) {
            $out[$k] = canonical($val);
        }
        ksort($out);
        return ['__obj__' => $out];
    }
    if (is_object($v)) { // a row of the generated class
        return canonical((object) get_object_vars($v));
    }
    if (is_array($v)) {
        $isList = array_is_list($v);
        $out = [];
        foreach ($v as $k => $val) {
            $out[$k] = canonical($val);
        }
        if ($isList) {
            return $out;
        }
        ksort($out);
        return ['__obj__' => $out];
    }
    if (is_float($v) && is_finite($v) && floor($v) === $v) {
        return (int) $v;
    }
    return $v;
}

// @implements GEN-2
function canonJson(mixed $v): string
{
    return (string) json_encode(canonical($v), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
}

// @implements GEN-2
function valuesEqual(mixed $a, mixed $b): bool
{
    return canonJson($a) === canonJson($b);
}

/**
 * The JSON-DOCUMENT string a batch-record / IN-list array binds as on MySQL, parsed to its value, so the
 * comparison reads its CONTENT and the key ORDER of a record does not matter — the go leg's
 * `normalizeJSONParam` twin. The generated module rebuilds an input record in the order of its declared
 * type, the TS leg keeps the order of the input, and JSON_TABLE extracts by `$.name`, so both are the
 * SAME param. A wrong value, a missing/extra key, or a non-JSON param still fails.
 */
// @implements GEN-2, SQL-2
function normalizeJsonParam(mixed $p): mixed
{
    if (is_bool($p)) {
        return (int) $p; // PHP binds a bool as 1 / 0
    }
    if (!is_string($p) || !in_array(ltrim($p)[0] ?? '', ['[', '{'], true)) {
        return $p;
    }
    $parsed = json_decode($p);
    if (json_last_error() !== JSON_ERROR_NONE) {
        return $p;
    }
    return is_array($parsed) ? array_map(bits(...), $parsed) : $parsed;
}

/** An element of a list, a tuple of keys, or a record of a batch: JSON_TABLE reads `true` and `1` as one value of a column. */
// @implements GEN-2
function bits(mixed $v): mixed
{
    if ($v instanceof \stdClass) {
        return (object) array_map(static fn (mixed $x): mixed => is_bool($x) ? (int) $x : $x, (array) $v);
    }
    if (is_array($v)) {
        return array_map(static fn (mixed $x): mixed => is_bool($x) ? (int) $x : $x, $v);
    }
    return is_bool($v) ? (int) $v : $v;
}

/**
 * A statement log with each param JSON-normalized (the observed and the expected log both pass here).
 *
 * @param list<array{sql: string, params: list<mixed>}> $statements
 * @return list<array{sql: string, params: list<mixed>}>
 */
// @implements GEN-2
function normalizedStatements(array $statements): array
{
    return array_map(static fn (array $s): array => ['sql' => $s['sql'], 'params' => array_map(normalizeJsonParam(...), $s['params'])], $statements);
}

/**
 * The expected statements AS THIS DRIVER MUST BIND THEM.
 *
 * The SQL text is byte-compared verbatim. Only one param form is driver-specific: PDO binds SCALARS
 * only, so a PostgreSQL array param rides as the `{…}` array-literal TEXT, where node-postgres (the
 * reference) binds a real array. This is not a looser comparison — the expected array is pushed
 * through the runtime's OWN encoder ({@see StaticBundle::pgArrayLiteral}, the same SSoT the leaf
 * binds with), so the assertion is "the leaf bound EXACTLY pgArrayLiteral(expected)". A different
 * array still fails.
 *
 * @param list<object> $statements
 * @return list<array{sql: string, params: list<mixed>}>
 */
// @implements GEN-2, SQL-2
function expectedStatementsFor(string $dialect, array $statements): array
{
    return array_map(static function (object $s) use ($dialect): array {
        $params = array_map(static function ($p) use ($dialect) {
            if (!is_array($p)) {
                return $p;
            }
            return $dialect === 'postgres'
                ? \LiteDbModel\Runtime\StaticBundle::pgArrayLiteral(canonical($p))
                : $p;
        }, $s->params);
        return ['sql' => $s->sql, 'params' => $params];
    }, $statements);
}

/**
 * The entry `$name` of `$mod` called with the vector's input bound to its parameters by name. The corpus
 * writes no value for a null argument, so a parameter the input leaves out is passed as null — as the go
 * runner reads it (`optI64` / `optStr`). Input the entry does not declare is an error.
 *
 * @param array<string, mixed> $input
 */
// @implements GEN-15
function callEntry(object $mod, string $name, array $input): mixed
{
    $method = new \ReflectionMethod($mod, $name);
    $params = array_map(static fn (\ReflectionParameter $p): string => $p->getName(), $method->getParameters());
    $extra = array_values(array_diff(array_keys($input), $params));
    if ($extra !== []) {
        throw new \TypeError("{$name}() does not declare the input " . json_encode($extra));
    }
    $args = [];
    foreach ($params as $param) {
        $args[$param] = $input[$param] ?? null;
        // A list of records is a list of the generated class the entry declares.
        if (preg_match('/@param list<(\\\\\S+)> \$' . $param . '\b/', (string) $method->getDocComment(), $m) === 1 && is_array($args[$param])) {
            $args[$param] = array_map(static fn (object $r): object => record($m[1], $r), $args[$param]);
        } elseif ($args[$param] instanceof \stdClass) {
            $args[$param] = record((string) (new \ReflectionParameter([$mod, $name], $param))->getType(), $args[$param]);
        }
    }
    return [$mod, $name](...$args);
}

/** `$got` with the relations `$want` has, each read as an application reads it: by the method of the row. */
// @implements GEN-2, REL-8
function withRelations(mixed $got, mixed $want): mixed
{
    if (is_array($got)) {
        return array_map(static fn (mixed $g, int|string $i): mixed => withRelations($g, is_array($want) ? $want[$i] ?? null : null), $got, array_keys($got));
    }
    if (!is_object($got) || !$want instanceof \stdClass) {
        return $got;
    }
    $own = [];
    foreach (get_object_vars($got) as $name => $v) {
        $own[$name === 'this_' ? 'this' : $name] = withRelations($v, null); // the generated class cannot have `$this`
    }
    foreach (get_object_vars($want) as $name => $of) {
        if (!array_key_exists($name, $own) && method_exists($got, $name)) {
            $own[$name] = withRelations($got->$name(), $of);
        }
    }
    return (object) $own;
}

/** `$given` as the generated class `$class`, the objects in it too. */
// @implements GEN-2
function record(string $class, \stdClass $given): object
{
    $args = (array) $given;
    if (array_key_exists('this', $args)) {
        $args['this_'] = $args['this'];
        unset($args['this']);
    }
    foreach ((new \ReflectionMethod($class, '__construct'))->getParameters() as $p) {
        $value = $args[$p->getName()] ?? null;
        if ($value instanceof \stdClass) {
            $args[$p->getName()] = record(ltrim((string) $p->getType(), '?'), $value);
        }
    }
    return new $class(...$args);
}
