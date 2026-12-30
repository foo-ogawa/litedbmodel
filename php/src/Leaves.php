<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * litedbmodel v2 SCP — the op-INDEPENDENT leaf transport (#141), PHP port of `src/scp/leaves.ts`
 * and the twin of the python `litedbmodel_runtime.leaves`.
 *
 * The op-agnostic (NOT per-op) leaves a bc `php-native` module calls DIRECTLY as static methods of this class
 * (`--leaf-transport-import 'LiteDbModel\Runtime\Leaves'`), with their declared arguments in order — the SAME
 * contract the rust/go typed-native runners call. A failure is an exception: the generated module applies the
 * node's policy Kind to it. PHP's native value model is the plain `\stdClass` record (the runtime `execute` seam
 * returns `PDO::FETCH_OBJ` rows), so a record needs no conversion.
 *
 *   - `query` (a read), `writeSQL` (a write: the number of rows written) and `writeReturning` (a write: the rows it
 *     wrote) build the statement from its parts ({@see statement()}), render `?`→dialect placeholders, bind params
 *     ({@see bindParams()}), and run it through the central execute/run seam — the ONLY driver contact. `opts->guard`
 *     is a statement's row cap ({@see LimitExceededError::check}). The rows are read by the function the generated
 *     module gives, once, by the positions of its columns.
 *   - `runSQL` — `DBModel::execute`: a raw statement through {@see rawExecute()}, the number of its rows.
 *   - `distinct` / `tuples` / `attach` — the relation key set and the in-memory grouping ({@see Grouping}).
 *   - `first` / `one` / `concat` / `batches` / `now` / `dateText` / `likeText` / `pageCount` / `jsonText` — the values a statement's result or
 *     params are made of.
 *
 * The generated module takes no driver argument, so a statement leaf resolves the execution context and the
 * dialect from the AMBIENT binding a caller opens with {@see Leaves::withTransport()} around its calls (the
 * php form of go's `BindLeafTransport` / rust's `with_ambient_context`; one request = one php process, so a
 * static slot is the request scope). It resolves the AMBIENT tx-scoped ctx pinned for the bound ctx's owner
 * ({@see currentContext()}) first so every statement inside a `withTransaction` scope of the tx's own
 * database runs on the tx-OWNED connection (a statement naming a DIFFERENT database is rejected) (the tx
 * boundary is the runtime's BEGIN/COMMIT/ROLLBACK, never baked into the generated runner); outside a tx it
 * falls back to the bound ctx.
 */
// @implements GEN-15, SQL-2, REL-1
final class Leaves
{
    /**
     * The `[sql, params]` a statement executes: `sql`, then for each part its `lead` and the `sql` of its items that
     * are not skipped, joined with its `join` (nothing when none is left), then its `tail`. The params follow the
     * text: `params`, then for each part the `params` of its remaining items and its `tailParams`. `null` when a
     * `needed` part has no item left — the statement is not run. Port of `src/scp/leaves.ts` `statementOf`: the
     * emitter hands over every boundary, so nothing here scans the SQL.
     *
     * @param list<mixed> $params
     * @param list<\stdClass>|null $parts
     * @return array{0: string, 1: list<mixed>}|null
     */
    // @implements GEN-15
    private static function statement(string $sql, array $params, ?array $parts): ?array
    {
        if ($parts === null) {
            return [$sql, $params];
        }
        foreach ($parts as $part) {
            $kept = array_values(array_filter($part->items, static fn (\stdClass $item): bool => !$item->skipped));
            if ($kept === [] && $part->needed) {
                return null;
            }
            if ($kept !== []) {
                $sql .= $part->lead . implode($part->join, array_map(static fn (\stdClass $item): string => $item->sql, $kept));
                foreach ($kept as $item) {
                    array_push($params, ...$item->params);
                }
            }
            $sql .= $part->tail;
            array_push($params, ...$part->tailParams);
        }
        return [$sql, $params];
    }

    /**
     * Bind a leaf's resolved param list for the driver per dialect — the SAME rule as TS
     * `leaves.encodeParams`, mirrored by the python / rust / go leaf transports.
     *
     * A list binds on PostgreSQL as the `{…}` array-literal TEXT (PDO binds scalars only) for `= ANY($1)`, and on
     * sqlite/mysql as ONE JSON text for `json_each` / `JSON_TABLE`. A scalar binds unchanged.
     *
     * @param list<mixed> $params
     * @return list<mixed>
     */
    // @implements SQL-2, REL-1-1
    private static function bindParams(array $params, string $dialect): array
    {
        foreach ($params as $i => $p) {
            if (!is_array($p)) {
                continue;
            }
            $params[$i] = match ($dialect) {
                'postgres' => StaticBundle::pgArrayLiteral($p),
                'mysql' => self::json(self::mysqlList($p)),
                default => self::sqliteList($p),
            };
        }
        return $params;
    }

    /**
     * The JSON of a list param of SQLite. A NaN or an infinity of an element, or of a field or cell of one, which
     * `json_encode` refuses, is written as TypeScript writes it: an infinity as a number past every double, which SQLite
     * reads as one, and NaN as null.
     *
     * @param array<mixed> $list
     */
    // @implements SQL-2, COL-3
    private static function sqliteList(array $list): string
    {
        $json = self::json($list);
        if ($json !== '' || json_last_error() !== JSON_ERROR_INF_OR_NAN) {
            return $json;
        }
        // A text made for this list stands for each infinity until it is written.
        $mark = 'inf' . bin2hex(random_bytes(8));
        $marked = static function (mixed $v, int $depth) use (&$marked, $mark): mixed {
            if (is_float($v) && !is_finite($v)) {
                return is_nan($v) ? null : $mark . ($v > 0 ? '+' : '-');
            }
            if ($depth === 0 || !(is_array($v) || is_object($v))) {
                return $v;
            }
            $of = array_map(static fn (mixed $x): mixed => $marked($x, $depth - 1), (array) $v);
            return is_object($v) ? (object) $of : $of;
        };
        $json = self::json(array_map(static fn (mixed $e): mixed => $marked($e, 1), $list));
        return str_replace(["\"{$mark}+\"", "\"{$mark}-\""], ['9e999', '-9e999'], $json);
    }

    /**
     * A list param as MySQL takes it out of JSON: it rounds a fraction it reads as a number, so a float — an element,
     * or a field or cell of one — goes as its text; one deeper is part of a document. NaN and the infinities, which it
     * cannot store, stay floats, which `json_encode` refuses, and the statement fails.
     *
     * @param  array<mixed> $list
     * @return array<mixed>
     */
    // @implements SQL-2, COL-3
    private static function mysqlList(array $list): array
    {
        foreach ($list as $i => $element) {
            if (is_float($element)) {
                $list[$i] = is_finite($element) ? StaticBundle::floatText($element) : $element;
                continue;
            }
            $fields = is_object($element) ? get_object_vars($element) : $element;
            if (!is_array($fields)) {
                continue;
            }
            $written = false;
            foreach ($fields as $name => $value) {
                if (is_float($value) && is_finite($value)) {
                    $fields[$name] = StaticBundle::floatText($value);
                    $written = true;
                }
            }
            if ($written) {
                $list[$i] = is_object($element) ? (object) $fields : $fields;
            }
        }
        return $list;
    }

    /** @var array{0: ExecutionContext, 1: string}|null the ambient binding (context + dialect), or null. */
    private static ?array $binding = null;

    /**
     * Run `$fn` — calls of a bc `php-native` module's entries — with the leaf transport bound to
     * `$driverOrCtx` (a raw `\PDO`, or an {@see ExecutionContext} whose routing / middleware / named-DB
     * registry then resolve per statement) and `$dialect`. The prior binding is restored on exit, so scopes
     * nest.
     *
     * The call is also the request scope of the connections ({@see ConnectionScope}): the first statement on a
     * pool checks out one connection, every later statement and transaction on that pool runs on it, and it
     * goes back when the outermost scope ends. {@see withMiddlewareScope()} opens the same scope, and a
     * `withTransport` inside it, or inside another `withTransport`, joins it. Once a scope has used a
     * database's writer, that database's reads stay on the writer until the scope ends.
     *
     * @template T
     * @param callable(): T $fn
     * @return T
     */
    // @implements REQ-1, REQ-2, REQ-3, REQ-4
    public static function withTransport(\PDO|ExecutionContext $driverOrCtx, string $dialect, callable $fn): mixed
    {
        $range = OpenRanges::enter('a request scope');
        $prior = self::$binding;
        self::$binding = [Context::of($driverOrCtx), $dialect];
        $scope = ConnectionScope::open();
        try {
            return $fn();
        } finally {
            if (OpenRanges::leave($range)) {
                self::$binding = $prior;
            }
            $scope?->close();
        }
    }

    /**
     * The ambient binding — else the {@see DBModel::setConfig()} configuration — or a LOUD failure: a
     * statement with no execution context has no connection to run on, and there is nothing else to fall
     * back to.
     *
     * @return array{0: ExecutionContext, 1: string}
     */
    // @implements CONF-1
    public static function bound(): array
    {
        $bound = self::boundOrNull();
        if ($bound === null) {
            throw new \LogicException(
                'litedbmodel: SQL with no database configured — call DBModel::setConfig([...]) at startup '
                . '(or run the call inside Leaves::withTransport($ctx, $dialect, $fn))'
            );
        }
        return $bound;
    }

    /**
     * {@see bound()}, or `null` before the database is configured.
     *
     * @return array{0: ExecutionContext, 1: string}|null
     * @internal
     */
    // @implements CONF-1
    public static function boundOrNull(): ?array
    {
        return self::$binding ?? DBModel::configured();
    }

    /**
     * The statement as the driver takes it: `?` rendered for the dialect after the statement is final (CLAUDE.md §2),
     * and the params bound ({@see bindParams()}).
     *
     * @param list<mixed> $params
     * @return array{0: string, 1: list<mixed>}
     */
    // @implements SQL-1, GEN-15
    private static function prepared(string $sql, array $params, string $dialect): array
    {
        [$sql, $params] = StaticBundle::laidOut($sql, $params);
        $sql = StaticBundle::renderPlaceholders(StaticBundle::scaled($sql, $params), $dialect);
        return [$sql, self::bindParams($params, $dialect)];
    }

    /** The seam INTENT: a write goes to the writer / the tx connection; `db` names the connection; `spec` is how the connection reads the rows ({@see readSpec()}). */
    // @implements RW-1
    private static function intent(bool $write, ?string $db, ?ReadSpec $spec = null): StatementIntent
    {
        return match (true) {
            $db !== null || $spec !== null => new StatementIntent($write, $db, false, $spec),
            $write => StatementIntent::write(),
            default => StatementIntent::read(),
        };
    }

    /**
     * How the connection reads the rows of a statement ({@see ReadSpec}): by `$keys` (the `keys` of `writeReturningSQL`),
     * the plan a write on MySQL gives the primary keys of its rows by, with its reads as the connection runs them
     * ({@see keyRead()}; the read before the write has `$last`, the last part of the write), and with the bytes of the
     * `passthrough` columns of `$cast` as their base64 text. `null` without either.
     *
     * @param list<\stdClass>|null $parts
     */
    // @implements GEN-12, CRUD-4-1
    private static function readSpec(?\stdClass $keys, ?\stdClass $cast, ?array $parts = null, string $dialect = ''): ?ReadSpec
    {
        $binary = $cast?->passthrough ?? [];
        if ($keys === null) {
            return $binary === [] ? null : new ReadSpec(null, $binary);
        }
        if ($keys->before !== null || $keys->after !== null) { // `duplicates` comes with `after`
            $keys = clone $keys;
            $keys->before = self::keyRead($keys->before, $parts ? [$parts[array_key_last($parts)]] : null, $dialect);
            $keys->after = self::keyRead($keys->after, null, $dialect);
            $keys->duplicates = self::keyRead($keys->duplicates, null, $dialect);
        }
        return new ReadSpec($keys, $binary);
    }

    /**
     * The context a statement runs on — the AMBIENT tx-scoped one when the leaf runs inside a `withTransaction` on
     * the bound context's owner (so every statement of the tx's own database resolves the tx-OWNED connection), else
     * the bound one — and the dialect: on a routed context, that of the database `$db` names (the driver of its
     * pools), else the binding's. A name nothing is registered under is refused where the statement is routed. In a
     * transaction of another database than its own (`null`: the default one), and none open on that, a statement runs
     * outside any.
     *
     * @return array{0: ExecutionContext, 1: string}
     */
    // @implements RW-1
    private static function active(?string $db): array
    {
        [$ctx, $dialect] = self::bound();
        if (!$ctx instanceof RoutingExecutionContext) {
            return [TxAmbient::for($ctx) ?? $ctx, $dialect];
        }
        $name = effectiveConnection($db);
        $active = TxAmbient::for($ctx, $name) ?? $ctx;
        if ($active->inTransaction() && effectiveConnection($active->connectionName()) !== $name) {
            $active = $ctx->outsideTransactions($db);
        }
        return [$active, ($db === null && !$active->outside ? null : $ctx->routing()->registry->driverOf($name)) ?? $dialect];
    }

    /**
     * The rows of a statement, checked against its cap (`relation` `""` ⇒ the `find` cap) and read as their declared
     * column types.
     *
     * @param list<\stdClass>|list<list<mixed>> $rows
     * @param list<int|string>|null $names the column of each cell of a row, when the rows are lists of them
     * @return list<\stdClass>|list<list<mixed>>
     */
    // @implements LIMIT-1, GEN-10, GEN-12
    private static function shaped(array $rows, ?\stdClass $opts, ?array $names = null): array
    {
        $guard = $opts?->guard;
        if ($guard !== null) {
            $find = $guard->relation === '';
            LimitExceededError::check($guard->limit, count($rows), $find ? 'find' : 'relation', $guard->model, $find ? null : $guard->relation);
        }
        $cast = $opts?->cast;
        if ($cast !== null && $names !== null) {
            return ColumnCast::cells($rows, $names, $cast);
        }
        if ($cast !== null) {
            ColumnCast::apply($rows, $cast);
        }
        return $rows;
    }

    // ── the method hooks of a statement's kind ─────────────────────────────────────────────────────
    //
    // `call` / `lead` / `at` / `paramsAt` are the constants the emitter writes at each call site: the operation
    // (`"User.find"`; `""` on a relation read), the word that joins a condition (` AND ` / ` WHERE `), where in `sql`
    // (in bytes) its WHERE ends, and how many of `params` the text before `at` binds. While no method hook is
    // registered, the one thing a leaf does with them is the check of {@see activeMethodHooks()}.

    /** The `at` a leaf is called with once the hooks of its statement ran around it: the statement runs as written. */
    private const HOOKED = -1;

    /** The kinds without a WHERE. */
    private const NO_WHERE = ['create' => true, 'createMany' => true];

    /** The reads the `query` hook runs on (`''` is a relation read). */
    private const QUERY_READS = ['find' => true, 'findOne' => true, '' => true];

    /**
     * Run the statement inside the method hooks of its kind (none on a relation read), each called `($model, $next,
     * $method)` with the model's name and the operation's {@see MethodCall}: the innermost `$next` runs
     * `$leaf($model, $kind, $sql, $params, $keys, $opts)` with the values the hooks set and the conditions they added, and
     * returns the number of rows it wrote or returned — on `count`, the count. What `$leaf` returned, or the rows a hook gave in
     * place of it, or `null` when a hook did not call `$next` and gave none.
     *
     * @param list<mixed> $params
     * @param callable(string, string, string, list<mixed>, ?\stdClass, ?\stdClass):(int|list<\stdClass>) $leaf
     */
    // @implements GEN-13
    private static function hooked(string $call, string $lead, int $at, int $paramsAt, string $sql, array $params, ?\stdClass $keys, ?\stdClass $opts, callable $leaf, bool $rowless = false): mixed
    {
        // `User.create:id,name;name=0`: the model with the kind, the columns of the model, and where the values it writes are.
        [$call, $named] = explode(':', $call, 2) + [1 => ''];
        [$columns, $places] = explode(';', $named, 2) + [1 => ''];
        $dot = strrpos($call, '.');
        $model = $dot === false ? '' : substr($call, 0, $dot);
        $kind = $dot === false ? $call : substr($call, $dot + 1);
        $class = isset(self::NO_WHERE[$kind]) ? MethodCall::class : WhereCall::class;
        $method = new $class($columns, $call, $places, $params, $opts?->parts, $rowless);
        $out = null;
        $statement = static function () use (&$out, $model, $kind, $method, $lead, $at, $paramsAt, $sql, $keys, $opts, $leaf): int {
            [$p, $k, $o] = $method->statement($keys, $opts);
            [$s, $p, $k, $o] = $method->conditions === []
                ? [$sql, $p, $k, $o]
                : self::withConditions($method->conditions, $lead, $at, $paramsAt, $sql, $p, $k, $o);
            $out = $leaf($model, $kind, $s, $p, $k, $o);
            if (is_int($out)) {
                return $out;
            }
            $method->gave($out);
            return $kind === 'count' ? (int) self::one($out)->count : count($out);
        };
        if ($kind !== '') {
            runMethod($kind, $model, $statement, [$method]);
        } else {
            $statement();
        }
        return $method->given() ?? $out;
    }

    /**
     * The statement with `$conditions` in its WHERE, joined with `AND`: the items of its last part when it has parts;
     * else at `$at` after `$lead`, their params after the first `$paramsAt`. On MySQL, the read of the keys before the
     * write ends where the write's WHERE does, so it takes them at its end.
     *
     * @param list<array{0: string, 1: list<mixed>}> $conditions
     * @param list<mixed> $params
     * @return array{0: string, 1: list<mixed>, 2: ?\stdClass, 3: ?\stdClass}
     */
    // @implements GEN-13
    private static function withConditions(array $conditions, string $lead, int $at, int $paramsAt, string $sql, array $params, ?\stdClass $keys, ?\stdClass $opts): array
    {
        $parts = $opts?->parts;
        if ($parts) {
            $last = clone $parts[array_key_last($parts)];
            foreach ($conditions as [$condition, $bound]) {
                $last->items[] = (object) ['params' => $bound, 'skipped' => false, 'sql' => $condition];
            }
            $opts = clone $opts;
            $opts->parts = [...array_slice($parts, 0, -1), $last];
            return [$sql, $params, $keys, $opts];
        }
        $text = $lead . implode(' AND ', array_column($conditions, 0));
        $added = array_merge(...array_column($conditions, 1));
        if ($keys?->before !== null) {
            $keys = clone $keys;
            $keys->before = clone $keys->before;
            $keys->before->sql .= $text;
            $keys->before->params = [...$keys->before->params, ...$added];
        }
        return [
            substr($sql, 0, $at) . $text . substr($sql, $at),
            [...array_slice($params, 0, $paramsAt), ...$added, ...array_slice($params, $paramsAt)],
            $keys,
            $opts,
        ];
    }

    /**
     * The read of {@see hooked()}: after `find` / `findOne` and on a relation read, inside the `query` hooks, which
     * see the statement as it is built and may pass another one on.
     *
     * @param list<mixed> $params
     * @return list<\stdClass>
     */
    // @implements GEN-13
    private static function hookedRead(string $model, string $kind, string $sql, array $params, ?\stdClass $keys, ?\stdClass $opts): array
    {
        if (!isset(self::QUERY_READS[$kind])) {
            return self::executeSQL($sql, $params, '', '', self::HOOKED, 0, $opts);
        }
        $stmt = self::statement($sql, $params, $opts?->parts);
        if ($stmt === null) {
            return [];
        }
        $built = $opts === null ? null : clone $opts;
        if ($built !== null) {
            $built->parts = null;
        }
        return runMethod(
            'query',
            $model === '' ? null : $model,
            static fn (string $s, array $p): array => self::executeSQL($s, $p, '', '', self::HOOKED, 0, $built),
            $stmt,
        );
    }

    /** @param list<mixed> $params */
    // @implements GEN-13
    private static function hookedWrite(string $model, string $kind, string $sql, array $params, ?\stdClass $keys, ?\stdClass $opts): int
    {
        return self::writeSQL($sql, $params, '', '', self::HOOKED, 0, $opts);
    }

    /**
     * @param list<mixed> $params
     * @return list<\stdClass>
     */
    // @implements GEN-13
    private static function hookedWriteReturning(string $model, string $kind, string $sql, array $params, ?\stdClass $keys, ?\stdClass $opts): array
    {
        return self::writeReturningSQL($sql, $params, $keys, '', '', self::HOOKED, 0, $opts);
    }

    /**
     * The `executeSQL` leaf, a READ: build the statement from `sql` and `opts->parts`, run it through the central
     * {@see execute()} seam and return its rows. `call` / `lead` / `at` / `paramsAt` are the method hooks' constants
     * ({@see hooked()}). A driver failure throws {@see SqlFailure}.
     *
     * @param list<mixed> $params
     * @return list<\stdClass>
     */
    // @implements GEN-15
    public static function executeSQL(string $sql, array $params, string $call = '', string $lead = '', int $at = 0, int $paramsAt = 0, ?\stdClass $opts = null): array
    {
        if (activeMethodHooks() !== [] && $at !== self::HOOKED) {
            return self::hooked($call, $lead, $at, $paramsAt, $sql, $params, null, $opts, self::hookedRead(...)) ?? [];
        }
        return self::rows($sql, $params, $opts);
    }

    /**
     * The `query` leaf, a READ whose rows `$read` makes the declared classes of: {@see executeSQL()}, and then `$read`,
     * once, with the rows as lists of cells and the position of each of `$fields['columns']` in them (null: the
     * statement has no such column). A list the statement does not give, a relation read after it, is empty:
     * {@see attach()} fills it in.
     *
     * @param list<mixed> $params
     * @param array{model: string, columns: list<array{0: string, 1: mixed}>} $fields
     * @param callable(list<array<int, mixed>>, list<int|null>): list<object> $read
     * @return list<object>
     */
    public static function query(string $sql, array $params, string $call, string $lead, int $at, int $paramsAt, ?\stdClass $opts, array $fields, callable $read): array
    {
        $cells = new Cells();
        $opts = self::reading($opts, $fields);
        $rows = activeMethodHooks() === [] ? self::rows($sql, $params, $opts, $cells) : self::executeSQL($sql, $params, $call, $lead, $at, $paramsAt, $opts);
        return self::made($rows, $cells->names, $fields, $read);
    }

    /** The `loadedOneKeyed` leaf: the relation of the one row a method read, whose key is `$key`. @param list<object> $children */
    // @implements REL-8
    public static function loadedOneKeyed(object $parent, string $name, array $children, mixed $key): object
    {
        $parent->_row()->loaded($name, $children, null, $key === null ? [] : [$key]);
        return $parent;
    }

    /**
     * The `loadedManyKeyed` leaf: the relation of the rows a method read together, for `$keys`. `$childKeys` is the key each
     * child is of.
     *
     * @param list<object> $parents
     * @param list<object> $children
     * @param list<mixed> $childKeys
     * @param list<mixed> $keys
     * @return list<object>
     */
    // @implements REL-8
    public static function loadedManyKeyed(array $parents, string $name, array $children, array $childKeys, array $keys): array
    {
        if ($parents !== []) {
            $parents[0]->_row()->loaded($name, $children, $childKeys, $keys);
        }
        return $parents;
    }

    /**
     * The `held` leaf: the children a method has read for `$row`, of `$key`, which are made already.
     *
     * @return list<object>
     */
    // @implements REL-8
    public static function held(object $row, string $name, mixed $key, array $fields, callable $read): array
    {
        return $row->_row()->held($name, $key);
    }

    /**
     * The `queryRows` leaf: {@see query()} for rows with relations, whose class has a static `_join(list<self> $rows, RowGroup
     * $group)`. They share what they were read as for {@see RowGroup::related()}.
     *
     * @param list<mixed> $params
     * @param array{model: string, columns: list<array{0: string, 1: mixed}>} $fields
     * @param callable(list<array<int, mixed>>, list<int|null>): list<object> $read
     * @return list<object>
     */
    // @implements REL-8
    public static function queryRows(string $sql, array $params, string $call, string $lead, int $at, int $paramsAt, ?\stdClass $opts, array $fields, callable $read): array
    {
        $read_as = null;
        $made = self::query($sql, $params, $call, $lead, $at, $paramsAt, $opts, $fields, static function (array $rows, array $pos) use ($read, &$read_as): array {
            $read_as = [$rows, $pos];
            return $read($rows, $pos);
        });
        // A row read alone gets its group when it first uses a relation.
        if ($read_as !== null && \count($made) > 1) {
            [$rows, $pos] = $read_as;
            $made[0]::_join($made, new RowGroup($rows, array_combine(array_column($fields['columns'], 0), $pos), $made[0]::RELATION_KEYS));
        }
        return $made;
    }

    /**
     * The `writeReturning` leaf: {@see writeReturningSQL()}, whose rows `$read` makes the declared classes of, as those of
     * {@see query()}.
     *
     * @param list<mixed> $params
     * @param array{model: string, columns: list<array{0: string, 1: mixed}>} $fields
     * @param callable(list<array<int, mixed>>, list<int|null>): list<object> $read
     * @return list<object>
     */
    // @implements CRUD-4-1
    public static function writeReturning(string $sql, array $params, ?\stdClass $keys, string $call, string $lead, int $at, int $paramsAt, ?\stdClass $opts, array $fields, callable $read): array
    {
        return self::made(self::writeReturningSQL($sql, $params, $keys, $call, $lead, $at, $paramsAt, self::reading($opts, $fields)), null, $fields, $read);
    }

    /**
     * `$opts` of a statement whose rows are read by `$fields` ({@see ReadSpec}).
     *
     * @param array{model: string, columns: list<array{0: string, 1: mixed}>} $fields
     */
    // @implements COL-8
    private static function reading(?\stdClass $opts, array $fields): \stdClass
    {
        $opts = $opts === null ? (object) ['db' => null, 'parts' => null, 'guard' => null, 'cast' => null] : clone $opts;
        $opts->fields = $fields;
        return $opts;
    }

    /**
     * The rows of a statement as `$read` makes them ({@see query()}).
     *
     * @param list<\stdClass>|list<list<mixed>> $rows
     * @param list<int|string>|null $names the column of each cell of a row, when the rows are lists of them
     * @param array{model: string, columns: list<array{0: string, 1: mixed}>} $fields
     * @return list<object>
     */
    private static function made(array $rows, ?array $names, array $fields, callable $read): array
    {
        if ($rows === []) {
            return [];
        }
        $columns = $fields['columns'];
        if ($names === null) { // records: those a middleware saw
            $names = array_column($columns, 0);
            foreach ($rows as $r => $row) {
                $own = get_object_vars($row);
                $rows[$r] = [];
                foreach ($names as $i => $name) {
                    if (array_key_exists($name, $own)) {
                        $rows[$r][$i] = $own[$name];
                    } elseif (self::isList($columns[$i][1])) {
                        $rows[$r][$i] = [];
                    }
                }
            }
            return $read(self::lists($rows, $fields, array_keys($names)), array_keys($names));
        }
        $at = array_flip($names);
        $width = count($names);
        $pos = [];
        $related = false;
        foreach ($columns as [$name, $type]) {
            $i = $at[$name] ?? null;
            if ($i === null && self::isList($type)) {
                $i = $width;
                $related = true;
            }
            $pos[] = $i;
        }
        if ($related) {
            foreach ($rows as &$row) {
                $row[] = [];
            }
            unset($row);
        }
        return $read(self::lists($rows, $fields, $pos), $pos);
    }

    /**
     * `$rows`, with each list of scalars of the type `$fields` declares: an element of another type fails. An integer is a
     * float too, and a whole float an integer. The digits of an integer are one in a column declared so: a sum of PostgreSQL
     * and MySQL is a decimal. Before PHP 8.4, PDO gives a float of PostgreSQL as its text. SQLite and MySQL have no arrays:
     * the cell is the text of a JSON list. The generated code sees to the rest: what is no list, a value of another type, and
     * a null.
     *
     * @param list<array<int, mixed>> $rows
     * @param array{model: string, columns: list<array{0: string, 1: mixed}>} $fields
     * @param list<int|null> $pos
     * @return list<array<int, mixed>>
     */
    // @implements COL-8-1
    private static function lists(array $rows, array $fields, array $pos): array
    {
        foreach ($fields['columns'] as $c => [$name, $type]) {
            if (($type === 'int' || ($type['nullable'] ?? null) === 'int') && $pos[$c] !== null) {
                foreach ($rows as $r => $row) {
                    $value = $row[$pos[$c]] ?? null;
                    if (is_string($value) && preg_match('/^-?[0-9]+$/D', $value) === 1 && ($integer = filter_var($value, FILTER_VALIDATE_INT)) !== false) {
                        $rows[$r][$pos[$c]] = $integer;
                    } elseif ($value !== null) {
                        break; // a column of a statement has one type
                    }
                }
                continue;
            }
            if (\PHP_VERSION_ID < 80400 && $pos[$c] !== null && ($type === 'float' || ($type['nullable'] ?? null) === 'float')) {
                foreach ($rows as $r => $row) {
                    $value = $row[$pos[$c]] ?? null;
                    if (is_string($value)) {
                        $rows[$r][$pos[$c]] = self::NOT_FINITE[$value] ?? (is_numeric($value) ? (float) $value : $value);
                    } elseif ($value !== null) {
                        break;
                    }
                }
                continue;
            }
            if (!is_array($type) || $pos[$c] === null) {
                continue;
            }
            $of = ($type['nullable'] ?? $type)['list'] ?? null;
            $of = is_array($of) ? ($of['nullable'] ?? null) : $of;
            if (!in_array($of, ['int', 'float', 'bool', 'string'], true)) {
                continue;
            }
            foreach ($rows as $r => $row) {
                $list = $row[$pos[$c]] ?? null;
                if (is_string($list) && is_array($items = json_decode($list)) && array_is_list($items)) {
                    $rows[$r][$pos[$c]] = $list = $items;
                }
                foreach (is_array($list) ? $list : [] as $i => $given) {
                    $x = self::element($of, $given);
                    $is = get_debug_type($x);
                    if ($is === $of || $x === null) {
                        if ($x !== $given) {
                            $rows[$r][$pos[$c]][$i] = $x;
                        }
                        continue;
                    }
                    if (!($of === 'float' && $is === 'int') && !($of === 'int' && $is === 'float' && $x === (float) (int) $x)) {
                        $got = ['int' => 'number', 'float' => 'number', 'bool' => 'boolean', 'string' => 'string', 'array' => 'array'][$is] ?? 'object';
                        throw new \BehaviorContractsNative\BehaviorError('TYPE_MISMATCH', "{$fields['model']}: {$name}[{$i}]: expected {$of}, got {$got}", [
                            'kind' => 'typeMismatch', 'model' => $fields['model'], 'field' => "{$name}[{$i}]", 'expectedType' => $of, 'actualWireType' => $got,
                            'rawValue' => is_string($x) ? $x : (string) json_encode($x, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE),
                        ]);
                    }
                    $rows[$r][$pos[$c]][$i] = $of === 'int' ? (int) $x : (float) $x;
                }
            }
        }
        return $rows;
    }

    /** The floats PostgreSQL gives a word for. */
    private const NOT_FINITE = ['NaN' => NAN, 'Infinity' => INF, '-Infinity' => -INF];

    /** An element of a list: PostgreSQL gives a NUMERIC as its text. */
    // @implements COL-8
    private static function element(string $of, mixed $x): mixed
    {
        if ($of !== 'float' || !is_string($x)) {
            return $x;
        }
        return self::NOT_FINITE[$x] ?? (preg_match('/^-?\d+(\.\d+)?$/D', $x) === 1 ? (float) $x : $x);
    }

    private static function isList(mixed $type): bool
    {
        return is_array($type) && isset($type['list']);
    }

    /**
     * The rows of a read. With `$cells`, as lists of cells where no middleware is to see them: `$cells->names` says so.
     *
     * @param list<mixed> $params
     * @return list<\stdClass>|list<list<mixed>>
     */
    private static function rows(string $sql, array $params, ?\stdClass $opts, ?Cells $cells = null): array
    {
        [$active, $dialect] = self::active($opts?->db);
        $stmt = self::statement($sql, $params, $opts?->parts);
        if ($stmt === null) {
            return [];
        }
        [$text, $bound] = self::prepared($stmt[0], $stmt[1], $dialect);
        $spec = self::readSpec(null, $opts?->cast ?? null);
        $fields = $dialect === 'postgres' ? ($opts->fields ?? null) : null;
        $asCells = $spec === null && $cells !== null && $active->middleware->isEmpty();
        if ($asCells || $fields !== null) {
            $spec = new ReadSpec(null, $spec?->binary ?? [], $asCells ? $cells : null, $fields);
        }
        $rows = execute($active, $text, $bound, self::intent(false, $opts?->db, $spec));
        return self::shaped($rows, $opts, $cells?->names);
    }

    /**
     * The `writeSQL` leaf: run the write through the central {@see run()} seam and return the number of rows it wrote.
     *
     * @param list<mixed> $params
     */
    // @implements GEN-15, TX-9
    public static function writeSQL(string $sql, array $params, string $call = '', string $lead = '', int $at = 0, int $paramsAt = 0, ?\stdClass $opts = null): int
    {
        if (activeMethodHooks() !== [] && $at !== self::HOOKED) {
            return self::hooked($call, $lead, $at, $paramsAt, $sql, $params, null, $opts, self::hookedWrite(...), true) ?? 0;
        }
        [$active, $dialect] = self::active($opts?->db);
        checkWrite($active, 'WRITE');
        $stmt = self::statement($sql, $params, $opts?->parts);
        if ($stmt === null) {
            return 0;
        }
        [$text, $bound] = self::prepared($stmt[0], $stmt[1], $dialect);
        return run($active, $text, $bound, self::intent(true, $opts?->db))->changes;
    }

    // @implements CRUD-4-1
    /**
     * The `writeReturningSQL` leaf: run the write through the row seam and return the rows it wrote — those of its
     * RETURNING (`keys` null), or, on MySQL, which has no RETURNING, what `keys` (the TS `_WrittenKeys`) says: the
     * primary keys of its rows ({@see MysqlReturning}).
     *
     * @param list<mixed> $params
     * @return list<\stdClass>
     */
    // @implements GEN-15, TX-9, CRUD-4, GEN-5
    public static function writeReturningSQL(string $sql, array $params, ?\stdClass $keys, string $call = '', string $lead = '', int $at = 0, int $paramsAt = 0, ?\stdClass $opts = null): array
    {
        if (activeMethodHooks() !== [] && $at !== self::HOOKED) {
            return self::hooked($call, $lead, $at, $paramsAt, $sql, $params, $keys, $opts, self::hookedWriteReturning(...)) ?? [];
        }
        [$active, $dialect] = self::active($opts?->db);
        checkWrite($active, 'WRITE');
        $parts = $opts?->parts;
        $stmt = self::statement($sql, $params, $parts);
        if ($stmt === null) {
            return [];
        }
        [$text, $bound] = self::prepared($stmt[0], $stmt[1], $dialect);
        $spec = self::readSpec($keys, $opts?->cast ?? null, $parts, $dialect);
        if ($dialect === 'postgres' && isset($opts->fields)) {
            $spec = new ReadSpec($spec?->returning, $spec?->binary ?? [], null, $opts->fields);
        }
        return self::shaped(execute($active, $text, $bound, self::intent(true, $opts?->db, $spec)), $opts);
    }

    /**
     * A read of `keys` as the connection runs it (leaves.ts `keysOf`): its `sql`, then — for the read before the write —
     * `$last`, the last part of the write (its WHERE), then its `tail`, with its params bound as the write's are. A part
     * left out of the write is left out of the read too, so a `needed` part that leaves the write unrun never reaches here.
     *
     * @param list<\stdClass>|null $last
     */
    // @implements CRUD-4-1
    private static function keyRead(?\stdClass $read, ?array $last, string $dialect): ?\stdClass
    {
        if ($read === null) {
            return null;
        }
        [$sql, $params] = self::statement($read->sql, $read->params, $last);
        [$sql, $params] = StaticBundle::laidOut($sql, $params);
        return (object) ['sql' => StaticBundle::scaled($sql, $params), 'params' => self::bindParams($params, $dialect), 'tail' => $read->tail];
    }

    /**
     * The statement of {@see DBModel::execute()}, through {@see rawExecute()}.
     *
     * @internal
     * @param list<mixed> $params
     */
    // @implements TX-9-1, RAW-2
    public static function executeRaw(string $sql, array $params, ?string $db = null): RawResult
    {
        [$active, $dialect] = self::active($db);
        [$text, $bound] = self::prepared($sql, $params, $dialect);
        return rawExecute($active, $text, $bound, false, $db);
    }

    /** The `writable` leaf: it fails where a write does, outside a transaction. */
    // @implements GEN-4, TX-9
    public static function writable(string $call, ?string $db = null): int
    {
        checkWrite(self::active($db)[0], 'WRITE');
        return 0;
    }

    /** The `takeLock` leaf: it runs `$sql`, which takes the lock a read of SQLite asks for, inside a transaction. */
    // @implements GEN-4, CRUD-9
    public static function takeLock(string $sql, ?string $db = null): int
    {
        [$active] = self::active($db);
        return $active->inTransaction() || $active->callerTransaction() ? run($active, $sql, [], self::intent(true, $db))->changes : 0;
    }

    /**
     * The `runSQL` leaf (`DBModel.execute` in a declaration): the number of its rows, which it drops.
     *
     * @param list<mixed> $params
     */
    // @implements TX-9-1
    public static function runSQL(string $sql, array $params, ?string $db = null): int
    {
        return self::executeRaw($sql, $params, $db)->rowCount ?? 0;
    }

    /**
     * The `transaction` leaf: {@see DBModel::transaction()} on the connection named `db` (`null` ⇒ the default) with
     * the options the record sets, returning what `$body` returns. A failure of `$body` is thrown as it is.
     *
     * @param callable():mixed $body
     */
    // @implements GEN-3, TX-10
    public static function runInTransaction(callable $body, ?string $db = null, ?\stdClass $options = null): mixed
    {
        // The record's field → the TransactionOptions named argument it sets.
        $fields = [];
        foreach (['retryOnError' => 'retryOnError', 'retryLimit' => 'retryLimit', 'retryDuration' => 'retryDurationMs', 'rollbackOnly' => 'rollbackOnly'] as $field => $argument) {
            if (($options?->{$field} ?? null) !== null) {
                $fields[$argument] = $options->{$field};
            }
        }
        return DBModel::transaction($body, $fields, $db);
    }

    /**
     * The `withWriter` leaf: {@see withWriter()} of the connection named `db` (`null` ⇒ the default), returning
     * what `$body` returns.
     *
     * @param callable():mixed $body
     */
    // @implements GEN-3, RW-3
    public static function runWithWriter(callable $body, ?string $db = null): mixed
    {
        return withWriter($body, self::bound()[0], $db);
    }

    /**
     * The `distinct` leaf: the keys, each once, without null.
     *
     * @param list<mixed> $keys
     * @return list<mixed>
     */
    // @implements REL-1
    public static function distinct(array $keys): array
    {
        return Grouping::distinct($keys);
    }

    /**
     * The `keysToMatch` leaf ({@see Grouping::keysToMatch()}).
     *
     * @param list<mixed> $keys
     * @param list<mixed> $childKeys
     * @return list<mixed>
     */
    // @implements REL-1
    public static function keysToMatch(array $keys, array $childKeys, bool $always): array
    {
        return Grouping::keysToMatch($keys, $childKeys, $always);
    }

    /**
     * The `withEqualKeys` leaf: each child after its key ({@see Grouping::withEqualKeys()}). One without a key is of none.
     *
     * @param list<object> $children
     * @param list<mixed> $childKeys
     * @param list<mixed> $asked
     * @param list<object{a: int, b: mixed}> $equal
     * @return list<object{a: mixed, b: object}>
     */
    // @implements REL-1
    public static function withEqualKeys(array $children, array $childKeys, array $asked, array $equal): array
    {
        [$children, $childKeys] = Grouping::withEqualKeys($children, $childKeys, $asked, $equal);
        $keyed = [];
        foreach ($childKeys as $i => $key) {
            if ($key !== null) {
                $keyed[] = (object) ['a' => $key, 'b' => $children[$i]];
            }
        }
        return $keyed;
    }

    /**
     * The `tuples` leaf: composite keys as a statement takes them, the JSON list of their tuples. A key of more than two
     * values is a pair whose `b` is one.
     *
     * @param list<object> $keys
     */
    // @implements REL-1
    public static function tuples(array $keys): string
    {
        return self::json(array_map(self::tuple(...), $keys));
    }

    /**
     * The `firsts` leaf: the first value of each composite key, the array of a column as PostgreSQL takes them.
     *
     * @param list<object> $keys
     * @return list<mixed>
     */
    // @implements REL-1
    public static function firsts(array $keys): array
    {
        return array_column($keys, 'a');
    }

    /**
     * The `seconds` leaf: the second value of each composite key, a pair of a key of more than two values.
     *
     * @param list<object> $keys
     * @return list<mixed>
     */
    // @implements REL-1
    public static function seconds(array $keys): array
    {
        return array_column($keys, 'b');
    }

    /** @param list<mixed> $list */
    // @implements SQL-2
    private static function json(array $list): string
    {
        return (string) json_encode($list, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }

    /** @return list<mixed> */
    private static function tuple(object $key): array
    {
        return is_object($key->b) ? [$key->a, ...self::tuple($key->b)] : [$key->a, $key->b];
    }

    /** The `first` leaf: the first row, or `null` when there is none. @param list<mixed> $rows */
    // @implements GEN-17
    public static function first(array $rows): mixed
    {
        return $rows[0] ?? null;
    }

    /** The `one` leaf: the first row; with none, {@see \OutOfRangeException}. @param list<mixed> $rows */
    // @implements GEN-4
    public static function one(array $rows): mixed
    {
        if ($rows === []) {
            throw new \OutOfRangeException('the statement returned no row');
        }
        return $rows[0];
    }

    /**
     * The `concat` leaf: the rows of every list, one list after another; ONE list is returned as it is, none is `[]`.
     *
     * @param list<list<mixed>> $lists
     * @return list<mixed>
     */
    // @implements GEN-5
    public static function concat(array $lists): array
    {
        return count($lists) === 1 ? $lists[0] : array_merge(...$lists);
    }

    /**
     * The `batches` leaf: `rows` in runs of `size` (`0` ⇒ one run), each split by `by`, a number for each row, in the order
     * they first appear: `{a, b}`, the first row of each, and its rows. A negative number splits with its neighbours only.
     *
     * @template T
     * @param list<T> $rows
     * @param list<int> $by
     * @return list<\stdClass>
     */
    // @implements GEN-4, CRUD-8
    public static function batches(array $rows, array $by, int $size): array
    {
        $out = [];
        $step = $size > 0 ? $size : max(count($rows), 1);
        for ($i = 0; $i < count($rows); $i += $step) {
            $groups = [];
            $at = $last = 0;
            foreach (array_slice($rows, $i, $step) as $k => $row) {
                $n = $by[$i + $k];
                $at += (int) ($n < 0 && $n !== $last);
                $last = $n;
                // Before any negative number, the number is the key: no string is made for a row.
                $groups[$at === 0 ? $n : "$n $at"][] = $row;
            }
            foreach ($groups as $run) {
                $out[] = (object) ['a' => $run[0], 'b' => $run];
            }
        }
        return $out;
    }

    /** The `now` leaf: the current time in UTC, as ISO 8601 text with milliseconds and `Z`. */
    // @implements GEN-4-1
    public static function now(): string
    {
        return (new \DateTimeImmutable('now', new \DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
    }

    /** The `dateText` leaf: `time` (ISO 8601 text) as `localDate` / `utcDate` (`YYYY-MM-DD`) or `localTime` (`YYYY-MM-DD HH:MM:SS.mmm`). */
    // @implements GEN-4-1, SEC-4
    public static function dateText(string $time, string $form): string
    {
        try {
            $d = new \DateTimeImmutable($time);
        } catch (\Exception) {
            throw new \InvalidArgumentException('litedbmodel dateText: expected ISO 8601 text, got a string of another form');
        }
        return match ($form) {
            'utcDate' => $d->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d'),
            'localDate' => $d->setTimezone(new \DateTimeZone(date_default_timezone_get()))->format('Y-m-d'),
            'localTime' => $d->setTimezone(new \DateTimeZone(date_default_timezone_get()))->format('Y-m-d H:i:s.v'),
            default => throw new \InvalidArgumentException("litedbmodel dateText: unknown form '{$form}'"),
        };
    }

    /** The `pageCount` leaf: `count`, the value of a `LIMIT` or an `OFFSET` (`clause`): a negative one fails, before its statement is sent. */
    // @implements COND-3
    public static function pageCount(string $clause, int $count): int
    {
        return $count >= 0 ? $count : throw new \InvalidArgumentException("{$clause} must be a non-negative integer (got number)");
    }

    /**
     * The `fractionKey` leaf: the text of a DECIMAL or a time in a key, as the database compares it: without the zeros its
     * column writes at the end of the fraction. A column of a row may be null.
     */
    // @implements REL-1
    public static function fractionKey(?string $text): ?string
    {
        return $text === null ? null : preg_replace_callback('/\.(\d*?)0+(?!\d)/', static fn (array $m): string => $m[1] === '' ? '' : ".{$m[1]}", $text, 1);
    }

    /** The `numberText` leaf: a number as JavaScript writes it. */
    // @implements COND-12, GEN-4
    public static function numberText(float $value): string
    {
        if (!is_finite($value)) {
            return is_nan($value) ? 'NaN' : ($value > 0 ? 'Infinity' : '-Infinity');
        }
        $size = abs($value);
        if ($size === 0.0) {
            return '0';
        }
        if ($size >= 1e-6 && $size < 1e21) {
            return ColumnCast::decimalText($value);
        }
        return str_replace('.0e', 'e', strtolower(StaticBundle::floatText($value)));
    }

    /**
     * The `numeral` leaf: `$text`, given for a DECIMAL column, as it is. One that writes no number fails: MySQL and SQLite
     * would take it for another value.
     */
    // @implements COL-4, GEN-11
    public static function numeral(string $text): string
    {
        return preg_match('/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iD', $text) === 1
            ? $text
            : throw new \InvalidArgumentException('litedbmodel numeral: expected a text that writes a number, got another text');
    }

    /** The `hexText` leaf: the bytes of a base64 text, in hex. */
    // @implements GEN-12-5
    public static function hexText(string $text): string
    {
        $bytes = base64_decode($text, true);
        return $bytes !== false && base64_encode($bytes) === $text
            ? bin2hex($bytes)
            : throw new \InvalidArgumentException('litedbmodel hexText: expected base64 text, got a string of another form');
    }

    /** The `likeText` leaf: `\` before each `%`, `_` and `\`, then `%` before it when `front` and after it when `back`. */
    // @implements COND-4
    public static function likeText(string $text, bool $front, bool $back): string
    {
        return ($front ? '%' : '') . addcslashes($text, '%_\\') . ($back ? '%' : '');
    }

    /**
     * The `jsonText` leaf: `value` as the text of a JSON document, without the fields of `omit` (paths, joined with `,`)
     * that are `null`. The generated module made `value` for this call, so they are taken out of it.
     */
    // @implements GEN-12-3, GEN-12-4
    public static function jsonText(mixed $value, string $omit): string
    {
        if ($omit !== '') {
            foreach (explode(',', $omit) as $path) {
                self::omit($value, $path);
            }
        }
        return json_encode($value, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
    }

    // @implements GEN-12-3, GEN-12-4
    private static function omit(mixed $value, string $path): void
    {
        if (is_array($value)) {
            foreach ($value as $item) {
                self::omit($item, $path);
            }
        } elseif ($value !== null) {
            [$name, $rest] = explode('.', $path, 2) + [1 => null];
            if ($rest !== null) {
                self::omit($value->{$name} ?? null, $rest);
            } elseif (!isset($value->{$name})) {
                unset($value->{$name});
            }
        }
    }
}
