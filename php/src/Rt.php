<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * The statement functions a generated module calls. Each runs ONE statement on the context
 * {@see Leaves::withTransport()} bound — which connection it runs on, whether a transaction is open and whether
 * a middleware sees it are decided per statement — and answers rows as lists, in column order.
 *
 *  - `$columns` names the statement's columns in order. A middleware answers `\stdClass` rows, whose
 *    properties may be in another order, so they are put back in this one.
 *  - `$step` is the node the statement belongs to: a failure is a `BehaviorError` that names it.
 *  - `$write` marks a write that answers rows (`… RETURNING`), which belongs on the writer connection.
 *  - `$db` is the named database of the model, or null for the default one.
 */
final class Rt
{
    private static ?ExecutionContext $ctx = null;
    private static string $dialect = '';
    private static ?StatementIntent $read = null;

    /**
     * Every row of a statement.
     *
     * @param list<mixed> $params
     * @param list<string> $columns
     * @return list<list<mixed>>
     */
    public static function query(string $sql, array $params, array $columns, string $step, bool $write = false, ?string $db = null): array
    {
        try {
            $ctx = TxAmbient::$pins === [] && self::$ctx !== null ? self::$ctx : self::context();
            self::finalize($sql, $params);
            return executeRows($ctx, $sql, $params, $columns, $write || $db !== null ? self::intent($write, $db) : self::$read ??= StatementIntent::read());
        } catch (\Exception $e) {
            throw self::failed($step, $e);
        }
    }

    /**
     * {@see query()} for a statement whose columns are known only from its result: `$at` receives column name =>
     * position (the last one of a repeated name), or `[]` when there is no row.
     *
     * @param list<mixed> $params
     * @param array<string, int>|null $at
     * @return list<list<mixed>>
     */
    public static function queryNamed(string $sql, array $params, ?array &$at, string $step, bool $write = false, ?string $db = null): array
    {
        try {
            $ctx = TxAmbient::$pins === [] && self::$ctx !== null ? self::$ctx : self::context();
            self::finalize($sql, $params);
            return executeNamedRows($ctx, $sql, $params, $at, $write || $db !== null ? self::intent($write, $db) : self::$read ??= StatementIntent::read());
        } catch (\Exception $e) {
            throw self::failed($step, $e);
        }
    }

    /**
     * The row of a statement that answers at most one, or null.
     *
     * @param list<mixed> $params
     * @param list<string> $columns
     * @return list<mixed>|null
     */
    public static function queryOptional(string $sql, array $params, array $columns, string $step, bool $write = false, ?string $db = null): ?array
    {
        $rows = self::query($sql, $params, $columns, $step, $write, $db);
        if (isset($rows[1])) {
            throw self::failed($step, new \UnexpectedValueException('expected at most 1 row, got more'));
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
    public static function queryOne(string $sql, array $params, array $columns, string $step, bool $write = false, ?string $db = null): array
    {
        $rows = self::query($sql, $params, $columns, $step, $write, $db);
        if (\count($rows) !== 1) {
            throw self::failed($step, new \UnexpectedValueException(
                $rows === [] ? 'expected 1 row, got none (the row may have been written)' : 'expected 1 row, got more',
            ));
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
    public static function queryRelation(string $sql, array $params, array $columns, string $step, int $limit, ?string $model, string $relation, ?string $db = null): array
    {
        $rows = self::query($sql, $params, $columns, $step, false, $db);
        try {
            LimitExceededError::check($limit, \count($rows), 'relation', $model, $relation);
        } catch (LimitExceededError $e) {
            throw self::failed($step, $e);
        }
        return $rows;
    }

    /**
     * A write that answers no rows: its `{changes, lastInsertRowid}`.
     *
     * @param list<mixed> $params
     */
    public static function exec(string $sql, array $params, string $step, ?string $db = null): \stdClass
    {
        try {
            $ctx = TxAmbient::$pins === [] && self::$ctx !== null ? self::$ctx : self::context();
            self::finalize($sql, $params);
            return self::summary(run($ctx, $sql, $params, self::intent(true, $db)));
        } catch (\Exception $e) {
            throw self::failed($step, $e);
        }
    }

    /**
     * The statement of a read with OPTIONAL predicates: `$head`, the predicates this call does not skip, `$tail`.
     * `$params` is the head's, and receives the statement's.
     *
     * @param list<mixed> $params
     * @param string $lead what opens the clause (`WHERE`, or `AND` after a predicate the head has)
     * @param list<array{0: bool, 1: string, 2: list<mixed>}> $frags `[skipped, sql, params]` in order
     * @param list<mixed> $tailParams
     */
    public static function where(string $head, array &$params, string $lead, array $frags, string $tail = '', array $tailParams = []): string
    {
        $clause = '';
        foreach ($frags as [$skipped, $sql, $bound]) {
            if (!$skipped) {
                $clause .= ($clause === '' ? " {$lead} " : ' AND ') . $sql;
                array_push($params, ...$bound);
            }
        }
        array_push($params, ...$tailParams);
        return $head . $clause . $tail;
    }

    /**
     * Run `$fn` with `$ctx` and `$dialect` bound; the prior binding is restored on exit, so scopes nest.
     *
     * @internal {@see Leaves::withTransport()} is the public form.
     * @template T
     * @param callable(): T $fn
     * @return T
     */
    public static function bound(ExecutionContext $ctx, string $dialect, callable $fn): mixed
    {
        $priorCtx = self::$ctx;
        $priorDialect = self::$dialect;
        self::$ctx = $ctx;
        self::$dialect = $dialect;
        try {
            return $fn();
        } finally {
            self::$ctx = $priorCtx;
            self::$dialect = $priorDialect;
        }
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
                'scp leaf: executeSQL called with no bound execution context — call the generated entry inside '
                . 'Leaves::withTransport($ctx, $dialect, $fn)'
            );
        }
        return TxAmbient::for(self::$ctx) ?? self::$ctx;
    }

    /**
     * Put a statement and its params in the bound dialect's final form: an array param is bound as one value, and
     * `?` becomes the dialect's placeholder.
     *
     * A COMPOSITE key set (an array whose elements are the key TUPLES) binds as ONE JSON array-of-tuples string
     * on EVERY dialect (#159): PostgreSQL expands it server-side with `json_array_elements`. Any other array is a
     * list of scalar cells: postgres binds it as the `{…}` array-literal TEXT (PDO binds scalars only) for
     * `= ANY($1)`, sqlite/mysql JSON-encode it for `json_each` / `JSON_TABLE`.
     *
     * @internal
     * @param list<mixed> $params
     */
    public static function finalize(string &$sql, array &$params): void
    {
        $postgres = self::$dialect === 'postgres';
        $arrays = [];
        foreach ($params as $i => $param) {
            if (\is_array($param)) {
                $arrays[$i] = $param;
            }
        }
        if ($postgres) {
            foreach ($arrays as $array) {
                // The DEFERRED `?::<T>[]` element type (#46) resolves from the REAL bound key set.
                $sql = StaticBundle::resolvePgArrayCast($sql, $array);
            }
            $sql = StaticBundle::renderPlaceholders($sql, 'postgres');
        }
        foreach ($arrays as $i => $array) {
            // No column class de-boxes to a nested list, so a list whose first element is an array is a key set.
            // An EMPTY one has no element to tell, so the statement tells: a composite batch expands its param
            // with `json_array_elements`, which rejects PostgreSQL's own empty array text `{}`.
            $tuples = $array === []
                ? str_contains($sql, 'json_array_elements($' . ($i + 1) . '::json)')
                : \is_array(reset($array));
            $params[$i] = $postgres && !$tuples
                ? StaticBundle::pgArrayLiteral($array)
                : (string) json_encode($array, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        }
    }

    /** @internal */
    public static function summary(RunInfo $info): \stdClass
    {
        return (object) ['changes' => $info->changes, 'lastInsertRowid' => $info->lastInsertRowid];
    }

    private static function intent(bool $write, ?string $db): StatementIntent
    {
        if ($db !== null) {
            return new StatementIntent($write, $db);
        }
        return StatementIntent::write();
    }

    private static function failed(string $step, \Exception $e): \BehaviorContractsNative\BehaviorError
    {
        $detail = property_exists($e, 'detail') && is_array($e->detail) ? $e->detail : null;
        return new \BehaviorContractsNative\BehaviorError(
            'OP_FAILED',
            "operation '{$step}' failed under 'fail' policy: {$e->getMessage()}",
            $detail,
            $e,
        );
    }
}
