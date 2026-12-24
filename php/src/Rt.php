<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * The statement functions a generated module calls. Each runs ONE statement on the context
 * {@see Leaves::withTransport()} bound — which connection it runs on, whether a transaction is open and whether
 * a middleware sees it are decided per statement — and answers rows as lists, in column order. A failure is
 * thrown as it is: the generated module wraps it with the name of its step.
 *
 *  - `$columns` names the statement's columns in order. A middleware answers `\stdClass` rows, whose
 *    properties may be in another order, so they are put back in this one.
 *  - `$write` marks a write that answers rows (`… RETURNING`), which belongs on the writer connection. A write runs
 *    only inside a transaction ({@see checkWriteAllowed()}).
 *  - `$db` is the named database of the model, or null for the default one.
 */
final class Rt
{
    /** What {@see Leaves::withTransport()} bound. @internal */
    public static ?ExecutionContext $ctx = null;
    /** @internal */
    public static string $dialect = '';
    /** $ctx is read-only, whatever transaction is open on its owner. @internal */
    public static bool $readOnly = false;

    /**
     * Every row of a statement.
     *
     * @param list<mixed> $params
     * @param list<string> $columns
     * @return list<list<mixed>>
     */
    // @implements FR-103, CR-001
    public static function query(string $sql, array $params, array $columns, bool $write = false, ?string $db = null): array
    {
        // context() and the placeholder render are looked at in place: a read of one row costs little else.
        $ctx = TxAmbient::$pins === [] && self::$ctx !== null ? self::$ctx : self::context();
        if ($write && (!$ctx->writable || TxAmbient::$readOnly || self::$readOnly)) {
            checkWriteAllowed(self::$ctx, db: $db);
        }
        if (self::$dialect === 'postgres') {
            $sql = StaticBundle::renderPlaceholders($sql, 'postgres');
        }
        $intent = $db === null ? ($write ? WRITE_INTENT : READ_INTENT) : new StatementIntent($write, $db);
        $conn = $ctx->connectionFor($intent);
        return $conn instanceof PositionalConnection && $ctx->middleware->isEmpty()
            ? $conn->rows($sql, $params, $columns)
            : positionalRows(execute($ctx, $sql, $params, $intent), $columns);
    }

    /**
     * The row of a statement that answers at most one, or null.
     *
     * @param list<mixed> $params
     * @param list<string> $columns
     * @return list<mixed>|null
     */
    // @implements FR-101, FR-104
    public static function queryOptional(string $sql, array $params, array $columns, bool $write = false, ?string $db = null): ?array
    {
        $rows = self::query($sql, $params, $columns, $write, $db);
        if (isset($rows[1])) {
            throw new RowCountError('expected at most 1 row, got more');
        }
        return $rows[0] ?? null;
    }

    /**
     * The row of a statement that answers exactly one.
     *
     * @param list<mixed> $params
     * @param list<string> $columns
     * @return list<mixed>
     */
    // @implements FR-102, FR-104
    public static function queryOne(string $sql, array $params, array $columns, bool $write = false, ?string $db = null): array
    {
        $rows = self::query($sql, $params, $columns, $write, $db);
        if (\count($rows) !== 1) {
            throw new RowCountError($rows === [] ? 'expected 1 row, got none (the row may have been written)' : 'expected 1 row, got more');
        }
        return $rows[0];
    }

    /**
     * {@see query()} for a relation's children, of which there may be at most `$limit` ({@see LimitExceededError}).
     *
     * @param list<mixed> $params
     * @param list<string> $columns
     * @return list<list<mixed>>
     */
    // @implements FR-803
    public static function queryRelation(string $sql, array $params, array $columns, int $limit, ?string $model, string $relation, ?string $db = null): array
    {
        $rows = self::query($sql, $params, $columns, false, $db);
        LimitExceededError::check($limit, \count($rows), 'relation', $model, $relation);
        return $rows;
    }

    /**
     * A write that answers no rows, inside a transaction: its `{changes, lastInsertRowid}`.
     *
     * @param list<mixed> $params
     */
    public static function exec(string $sql, array $params, ?string $db = null): \stdClass
    {
        $ctx = self::context();
        if (!$ctx->writable || TxAmbient::$readOnly || self::$readOnly) {
            checkWriteAllowed(self::$ctx, db: $db);
        }
        $sql = StaticBundle::renderPlaceholders($sql, self::$dialect);
        return self::summary(run($ctx, $sql, $params, $db === null ? WRITE_INTENT : new StatementIntent(true, $db)));
    }

    /**
     * The statement of a read with OPTIONAL predicates: `$head`, the predicates this call does not skip, `$tail`.
     * Returns its text and its values, in the order of the placeholders.
     *
     * @param list<mixed> $params
     * @param string $lead what opens the clause (`WHERE`, or `AND` after a predicate the head has)
     * @param list<array{0: bool, 1: string, 2: list<mixed>}> $frags `[skipped, sql, params]` in order
     * @param list<mixed> $tailParams
     * @return array{0: string, 1: list<mixed>}
     */
    // @implements FR-708
    public static function where(string $head, array $params, string $lead, array $frags, string $tail = '', array $tailParams = []): array
    {
        $clause = '';
        foreach ($frags as [$skipped, $sql, $bound]) {
            if (!$skipped) {
                $clause .= ($clause === '' ? " {$lead} " : ' AND ') . $sql;
                array_push($params, ...$bound);
            }
        }
        array_push($params, ...$tailParams);
        return [$head . $clause . $tail, $params];
    }

    /**
     * The context a statement runs on: the transaction open on the bound context's owner, else the bound context.
     * With none bound there is no connection to run on, and it is an error.
     *
     * @internal
     */
    public static function context(): ExecutionContext
    {
        if (self::$ctx === null) {
            throw new \LogicException(
                'scp leaf: a statement ran with no bound execution context — call the generated entry inside '
                . 'Leaves::withTransport($ctx, $dialect, $fn)'
            );
        }
        return TxAmbient::for(self::$ctx) ?? self::$ctx;
    }

    /**
     * A LIST param as the one JSON text a statement expands: `json_each` (SQLite), `JSON_TABLE` (MySQL), and on
     * every dialect a composite key set, whose elements are the key tuples (`json_array_elements` on PostgreSQL).
     * The statement functions take scalars, so the generated module calls this, or {@see pgArray()}, in place.
     *
     * @param list<mixed> $list
     */
    public static function jsonArray(array $list): string
    {
        if (ini_get('serialize_precision') === '-1') {
            return self::json($list);
        }
        // json_encode writes a float with that many digits: it is written as a marked text, and the marks are taken away.
        return (string) preg_replace('/"\\\\u0000float:([-+.0-9E]+)"/', '$1', self::json(self::withFloats($list, "\0float:")));
    }

    /**
     * {@see jsonArray()} of a list with fractions, or of records or tuples with some, for MySQL: it rounds a fraction it reads
     * out of JSON as a number, so one goes as its text. NaN and the infinities, which it cannot store, stay what no JSON text
     * holds, and the statement fails.
     *
     * @param list<mixed> $list
     */
    public static function jsonArrayFractions(array $list): string
    {
        return self::json(self::withFloats($list, ''));
    }

    /** @param array<mixed> $list */
    private static function json(array $list): string
    {
        return (string) json_encode($list, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }

    /**
     * The list with each finite float as its text after `$mark`, inside the records (arrays or objects) and tuples of it too.
     *
     * @param  list<mixed> $list
     * @return list<mixed>
     */
    private static function withFloats(array $list, string $mark): array
    {
        foreach ($list as $i => $element) {
            if (is_float($element)) {
                $list[$i] = is_finite($element) ? $mark . StaticBundle::floatText($element) : $element;
                continue;
            }
            $fields = is_object($element) ? get_object_vars($element) : $element;
            if (!is_array($fields)) {
                continue;
            }
            $written = false;
            foreach ($fields as $name => $value) {
                if (is_float($value) && is_finite($value)) {
                    $fields[$name] = $mark . StaticBundle::floatText($value);
                    $written = true;
                }
            }
            if ($written) {
                $list[$i] = $fields;
            }
        }
        return $list;
    }

    /**
     * A LIST param as the text of a PostgreSQL array, for `= ANY(?::<type>[])`.
     *
     * @param list<mixed> $list
     */
    public static function pgArray(array $list): string
    {
        return StaticBundle::pgArrayLiteral($list);
    }

    /** @internal */
    public static function summary(RunInfo $info): \stdClass
    {
        return (object) ['changes' => $info->changes, 'lastInsertRowid' => $info->lastInsertRowid];
    }
}
