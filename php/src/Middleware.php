<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * litedbmodel v2 SCP — the **middleware layer** (Phase D / #96, PHP).
 *
 * The PHP port of the Phase D **API REFERENCE** `src/scp/middleware.ts` (#92), mirroring the rust
 * (#93) / go (#94) / python (#95) ports. It builds ON the Phase A {@see ExecutionContext} seam (the
 * empty {@see MiddlewareChain} hook Phase A reserved) — it does NOT restructure the seam; it makes the
 * reserved hook real. It mirrors the TS contract exactly: the registration surface, the SQL-level
 * `execute(next, sql, params)` chain contract + APPLIED ORDER, the
 * standard {@see Logger()} middleware, and the raw {@see rawExecute()} / {@see rawQuery()}
 * API that goes THROUGH the exec-context seam (so middleware + connection routing + transaction all
 * still apply).
 *
 * ## The hook (design §4)
 *
 *   - **SQL-level `execute` hook** — `(sql, params, next) => mixed`. Wraps EVERY statement that
 *      funnels through the central seam ({@see execute()} / {@see run()} / {@see TxControl}), so
 *      read, write, tx-control (BEGIN/COMMIT/ROLLBACK/isolation-SET), and relation-batch SQL are ALL
 *      intercepted. A middleware can observe / rewrite (`next(sql', params')`) / time / short-circuit
 *      (return without calling `next`). This is the seam's {@see MiddlewareChain} folded around the
 *      connection-resolve terminal.
 *
 *      **Runtime tx-control IS middleware-visible (owner option A, Phase D #96 — 5-language parity):**
 *      the transaction() combinator ({@see withTransactionDecided()}) issues its own bracketing
 *      `BEGIN`/`COMMIT`/`ROLLBACK` (+ isolation `SET`) THROUGH the seam ({@see TxControl}) on the
 *      pinned owned connection — so a registered middleware observes them, exactly as the TS reference
 *      routes BEGIN/COMMIT through `runAsync`. The physical tx-control statement stays `exec()` on the
 *      SAME owned connection (a prepared tx-control statement is unreliable on live PG/MySQL), so the
 *      audited Phase A/B ownership + atomicity + isolation-SET ordering are unchanged. Tx-control is
 *      exempt from the write=tx GUARD (it OPENS the very scope the guard checks). Body writes, reads,
 *      and relation batches inside the transaction ALL funnel through the seam and ARE intercepted too.
 *
 *   - **method-level hooks** — keyed by the KIND of the operation a generated method runs (`find` /
 *      `findOne` / `findById` / `count` / `create` / `createMany` / `update` / `updateMany` / `delete`).
 *      The generated method passes the kind to its statement leaf as a constant (`"User.find"`), so it is
 *      never read from the SQL. A hook is `($model, callable $next, mixed ...$args)`, bound to the state as
 *      `$this`: `$model` is the model's name, and the one argument is the operation's {@see MethodCall}, which
 *      tells whether the model has a column ({@see MethodCall::hasColumn()}), has the values a write gives and the rows the
 *      statement gave ({@see MethodCall::set()}, {@see MethodCall::setRows()}) and, except on `create` /
 *      `createMany`, adds a condition to the statement's WHERE ({@see WhereCall::where()}).
 *      `$next(...$args)` runs the rest of the chain and the statement and returns the number of rows it
 *      returned or wrote (on `count`, the count); what is passed to `$next` and what the hook returns are not
 *      read — what the hook did to the call takes effect. A hook that does not call `$next` ends the
 *      operation with no row, or with those it gave. A relation read has no kind of its own, so these hooks do not fire on it. The
 *      `query` hook, `($model, callable $next, string $sql, array $params)`, runs after `find` / `findOne`, on a
 *      relation read and on {@see rawQuery()}, on the statement with the conditions added; it may pass another
 *      `$sql` / `$params` to `$next`. {@see runMethod()} runs any hook with the arguments its caller gives.
 *
 * ## Registration + APPLIED ORDER (the 5-language contract — v1 `DBModel.use` parity)
 *
 * {@see registerMiddleware()} / {@see use_()} append to an ordered stack and return an un-register
 * closure. The stack is folded so the FIRST-registered middleware is the OUTERMOST wrapper: given
 * `use(A); use(B)`, a statement runs `A.before → B.before → «execute» → B.after → A.after`. The fold
 * ({@see MiddlewareChain::wrap()}) walks the stack from LAST to FIRST building `next`, so index 0 ends
 * up outermost. This ORDER is the normative contract the ports share.
 *
 * ## Per-scope isolation (PHP-specific — HONEST note)
 *
 * The TS reference uses `AsyncLocalStorage` so N concurrent HTTP requests each mutate their OWN
 * registry + per-request state and never serialize on one global slot. **PHP is 1-request-1-process:
 * there is no in-process concurrency to isolate**, so the ALS cross-talk mechanism has nothing to
 * guard against — the "two concurrent scopes don't see each other's middleware" test that TS runs is
 * genuinely N/A here (it is NOT faked). What IS applicable and IS real:
 *
 *   - **explicit-registry scope** — {@see Registry} is a first-class value: you can build one, pass it
 *     as the EXPLICIT `$registry` arg to the registration/dispatch calls, and thread it through the
 *     seam. This is the §3-table "php = an explicit registry arg" mechanism — the honest
 *     single-threaded analogue of the ALS scope.
 *   - **scoped registration** — {@see withMiddlewareScope()} pins an ISOLATED registry (a COPY of the
 *     currently-visible one, or empty) as the AMBIENT registry for the duration of a callback + restores
 *     the prior on exit (the same process-scoped-holder pattern as {@see TxAmbient}). Registrations +
 *     per-scope state inside the callback mutate ONLY that scope; the prior registry is untouched. This
 *     is what the unit tests use so the process-global default stays clean (an unregistered chain is
 *     byte-identical — the conformance/livedb runners register none).
 *
 * ## Fold direction + empty-chain passthrough (the reproduced invariants)
 *
 *   - **fold last→first, index 0 OUTERMOST** — {@see MiddlewareChain::wrap()} builds `next` walking the stack from LAST to FIRST, so the first-registered wrapper
 *     is outermost.
 *   - **empty / unregistered chain ⇒ byte-identical passthrough** — an empty SQL stack makes `wrap`
 *     return `$next($sql, $params)` verbatim.
 *
 * NB native registration (design §4 "native 側でも登録可"): {@see registerMiddleware()} appends a
 * PHP-closure {@see MiddlewareDescriptor} to the ctx chain; the CHAIN CONTRACT + ORDER above is the
 * shared 5-language contract, the middleware BODY is the language's closure. TS is the reference shape.
 */

// ── Method-level hooks (design §4 level 2) — the operation a generated method runs ──

/** The method-hook keys: the kinds of the operations, then `query`. @internal */
// @implements GEN-13
const METHOD_KINDS = ['find', 'findOne', 'findById', 'count', 'create', 'createMany', 'update', 'updateMany', 'delete', 'query'];

/**
 * The argument a method hook of a kind gets from a generated method: its operation. It has the values the statement writes
 * ({@see values()}, {@see set()}) and, after `$next`, the rows it gave ({@see rows()}, {@see setRows()}).
 */
// @implements GEN-13
class MethodCall
{
    /** @var list<array{0: string, 1: list<mixed>}> the conditions the hooks added, `[sql, params]` each, in order. */
    public array $conditions = [];

    /** One param is the list of a column's values, one for each record. */
    private readonly bool $batch;

    /** @var list<\stdClass>|null the records of a batch, once a hook set a value of them */
    private ?array $records = null;

    /** @var list<\stdClass> */
    private array $rows = [];

    /** A hook gave the rows. */
    private bool $given = false;

    /**
     * @param string $columns the names of the model's columns, joined with `,`, as the generated method passes them.
     * @param string $name the model with the kind: `User.create`
     * @param string $places where the values of the columns are, as the emitter wrote them (`places` of src/scp/emit/emitter.ts)
     * @param list<mixed> $params
     * @param list<\stdClass>|null $parts
     * @param bool $rowless the statement gives no rows a hook could replace
     */
    // @implements GEN-13
    public function __construct(
        private readonly string $columns = '',
        private readonly string $name = '',
        private readonly string $places = '',
        private array $params = [],
        private ?array $parts = null,
        private readonly bool $rowless = false,
    ) {
        $this->batch = str_ends_with($name, '.createMany') || str_ends_with($name, '.updateMany');
    }

    /**
     * Whether the model has the column `$name` — a whole name of the ones the generated method passes, so `"id"` is
     * not `"tenant_id"`. It reads them where they are and builds nothing.
     */
    // @implements GEN-13
    public function hasColumn(string $name): bool
    {
        $end = strlen($name);
        $at = $end === 0 ? false : strpos($this->columns, $name);
        while ($at !== false) {
            if (($at === 0 || $this->columns[$at - 1] === ',') && ($at + $end === strlen($this->columns) || $this->columns[$at + $end] === ',')) {
                return true;
            }
            $at = strpos($this->columns, $name, $at + 1);
        }
        return false;
    }

    /**
     * The values the write gives `$column`: one for a create or an update, and one for each record of a createMany or an
     * updateMany. `null` when the statement has no value of it: it does not write the column, or writes SQL to it.
     *
     * @return list<mixed>|null
     */
    // @implements GEN-13
    public function values(string $column): ?array
    {
        $place = $this->place($column);
        if ($place === null) {
            return null;
        }
        $values = $this->valuesAt($place[0], $column);
        return $place[2] ? array_map(static fn (?string $hex): ?string => $hex === null ? null : base64_encode((string) hex2bin($hex)), $values) : $values;
    }

    /**
     * Give `$column` other values, before `$next`: one for every record, or as many as there are records. A value is what
     * {@see WhereCall::where()} binds: a time and a JSON document are text, and bytes are base64. It throws, and nothing is sent,
     * when the statement does not write the column or the value cannot be another one: SQL, a key of an updateMany, a column some
     * records leave out, or a value MySQL gives the primary keys back by.
     */
    // @implements GEN-13
    public function set(string $column, mixed ...$values): void
    {
        $refused = fn (string $why): \LogicException => new \LogicException("litedbmodel middleware: {$this->name} cannot set {$column}: {$why}");
        $place = $this->place($column) ?? throw $refused('the statement has no value of the column');
        [$at, $settable, $inHex] = $place;
        if (!$settable) {
            throw $refused('the value is a key of the statement, or some records leave it out');
        }
        $count = count($this->valuesAt($at, $column));
        $values = array_values($values);
        if (count($values) !== 1 && count($values) !== $count) {
            throw $refused(count($values) . " values for {$count} records");
        }
        $values = count($values) === 1 ? array_fill(0, $count, $values[0]) : $values;
        $values = $inHex ? array_map(static fn (?string $text): ?string => $text === null ? null : Leaves::hexText($text), $values) : $values;
        if ($at === null) {
            $this->records = array_map(static function (object $record, mixed $value) use ($column): \stdClass {
                $record = (object) get_object_vars($record);
                $record->{$column} = $value;
                return $record;
            }, $this->recordList(), $values);
            $this->params = self::withRecords($this->params, $this->records);
            foreach ($this->parts ?? [] as $p => $part) {
                $this->parts[$p] = clone $part;
                $this->parts[$p]->tailParams = self::withRecords($part->tailParams, $this->records);
            }
            return;
        }
        [$part, $item, $param] = $at;
        $value = $this->batch ? $values : $values[0];
        if ($item === null) {
            $this->params[$param] = $value;
            return;
        }
        $this->parts[$part] = clone $this->parts[$part];
        $this->parts[$part]->items[$item] = clone $this->parts[$part]->items[$item];
        $this->parts[$part]->items[$item]->params[$param] = $value;
    }

    /**
     * The rows the statement gave, after `$next`: those of a read, the primary keys of a write with `returning`, and for a
     * count one row with the column `count`.
     *
     * @return list<\stdClass>
     */
    // @implements GEN-13
    public function rows(): array
    {
        return $this->rows;
    }

    /**
     * Give the caller `$rows` in place of the statement's own, after `$next` or without it. It throws when the caller gets no
     * rows of the statement: a write without `returning`, and a create on MySQL that gives back a key it was given.
     *
     * @param list<\stdClass> $rows
     */
    // @implements GEN-13
    public function setRows(array $rows): void
    {
        if ($this->rowless || str_ends_with($this->places, '!')) {
            throw new \LogicException("litedbmodel middleware: {$this->name} gives back no rows of its statement to replace");
        }
        $this->rows = $rows;
        $this->given = true;
    }

    /**
     * The params, the `keys` and the `opts` of the statement with the values the hooks set. On MySQL the reads of `$keys` take
     * the records too.
     *
     * @return array{0: list<mixed>, 1: ?\stdClass, 2: ?\stdClass}
     * @internal
     */
    // @implements GEN-13
    public function statement(?\stdClass $keys, ?\stdClass $opts): array
    {
        if ($this->records !== null && $keys !== null) {
            $keys = clone $keys;
            foreach (['before', 'after', 'duplicates'] as $read) {
                if ($keys->{$read} !== null) {
                    $keys->{$read} = clone $keys->{$read};
                    $keys->{$read}->params = self::withRecords($keys->{$read}->params, $this->records);
                }
            }
        }
        if ($opts !== null && $this->parts !== $opts->parts) {
            $opts = clone $opts;
            $opts->parts = $this->parts;
        }
        return [$this->params, $keys, $opts];
    }

    /**
     * The statement gave `$rows`.
     *
     * @param list<\stdClass> $rows
     * @internal
     */
    // @implements GEN-13
    public function gave(array $rows): void
    {
        $this->rows = $rows;
        $this->given = false;
    }

    /**
     * The rows a hook gave in place of the statement's, or `null`.
     *
     * @return list<\stdClass>|null
     * @internal
     */
    // @implements GEN-13
    public function given(): ?array
    {
        return $this->given ? $this->rows : null;
    }

    /**
     * Where the value of `$column` is — `null`, a field of the records, or the part, its item and the param of it (no item: a
     * param of the statement itself) — and whether a hook can set it.
     *
     * @return array{0: array{0: int, 1: ?int, 2: int}|null, 1: bool, 2: bool}|null
     */
    // @implements GEN-13
    private function place(string $column): ?array
    {
        foreach (explode(',', $this->places) as $place) {
            $end = strcspn($place, '=!');
            if ($end === 0 || substr($place, 0, $end) !== $column) {
                continue;
            }
            $settable = $place[$end] === '=';
            $inHex = str_ends_with($place, 'x');
            if ($place[$end + 1] === '@') {
                return $this->recordList() === [] ? null : [null, $settable, $inHex];
            }
            $at = $this->paramAt((int) substr($place, $end + 1));
            return $at === null ? null : [$at, $settable, $inHex];
        }
        return null;
    }

    /**
     * The param numbered `$n` through the whole statement; `null` when this call leaves it out.
     *
     * @return array{0: int, 1: ?int, 2: int}|null
     */
    // @implements GEN-13
    private function paramAt(int $n): ?array
    {
        if ($n < count($this->params)) {
            return [0, null, $n];
        }
        $n -= count($this->params);
        foreach ($this->parts ?? [] as $p => $part) {
            foreach ($part->items as $i => $item) {
                if ($n < count($item->params)) {
                    return $item->skipped ? null : [$p, $i, $n];
                }
                $n -= count($item->params);
            }
            $n -= count($part->tailParams);
        }
        return null;
    }

    /**
     * @param array{0: int, 1: ?int, 2: int}|null $at
     * @return list<mixed>
     */
    // @implements GEN-13
    private function valuesAt(?array $at, string $column): array
    {
        if ($at === null) {
            return array_map(static fn (object $record): mixed => $record->{$column}, $this->recordList());
        }
        [$part, $item, $param] = $at;
        $value = $item === null ? $this->params[$param] : $this->parts[$part]->items[$item]->params[$param];
        return $this->batch ? $value : [$value];
    }

    /**
     * The records of a batch, which a param of the statement or of one of its parts is.
     *
     * @return list<object>
     */
    // @implements GEN-13
    private function recordList(): array
    {
        foreach ([$this->params, ...array_map(static fn (\stdClass $part): array => $part->tailParams, $this->parts ?? [])] as $params) {
            foreach ($params as $p) {
                if (self::isRecords($p)) {
                    return $p;
                }
            }
        }
        return [];
    }

    /** Whether a param is the list of the records of a batch: no other param is a list of rows. */
    // @implements GEN-13
    private static function isRecords(mixed $p): bool
    {
        return is_array($p) && is_object($p[0] ?? null);
    }

    /**
     * `$params` with `$records` for the list of them.
     *
     * @param list<mixed> $params
     * @param list<\stdClass> $records
     * @return list<mixed>
     */
    // @implements GEN-13
    private static function withRecords(array $params, array $records): array
    {
        return array_map(static fn (mixed $p): mixed => self::isRecords($p) ? $records : $p, $params);
    }
}

/** {@see MethodCall} of an operation that has a WHERE (every kind but `create` / `createMany`). */
// @implements GEN-13
final class WhereCall extends MethodCall
{
    /** Add `$sql` (a `?` for each of `$params`) to the statement's WHERE, joined with `AND`. */
    // @implements GEN-13
    public function where(string $sql, mixed ...$params): void
    {
        $this->conditions[] = ["({$sql})", array_values($params)]; // it may have an OR
    }
}

// ── The middleware descriptor (the registration unit) ──────────────────────────

/**
 * A registered middleware: its (optional) SQL-level hook, its method hook of each key, and a per-scope
 * STATE factory + token. {@see registerMiddleware()} registers ONE of these. Built by
 * {@see createMiddleware()} from the ergonomic (v1-shaped) config; a hand-built descriptor is also
 * accepted. Mirrors the TS `MiddlewareDescriptor`.
 */
// @implements GEN-13
final class MiddlewareDescriptor
{
    /** The logger of {@see DBModel::setConfig()}, which is not the application's to clear or to leave out of a scope. @internal */
    public bool $kept = false;

    /**
     * One middleware: its SQL-level hook and how its per-scope state is made.
     *
     * @param (callable(string, list<mixed>, callable):mixed)|null $sql the SQL-level `execute` hook
     *        `(sql, params, next)` (design §4 level 1), if any.
     * @param array<string, callable> $methods the method hook of each key, called `($model, $next, ...$args)`.
     * @param object|null $stateToken the identity key for this middleware's per-scope state instance
     *        in a {@see Registry} (a distinct `new \stdClass` per descriptor); null ⇒ no state.
     * @param (callable():object)|null $freshState builds a FRESH state object (a deep copy of the
     *        config's initial state) on first access in a scope; null ⇒ no state.
     */
    // @implements GEN-13
    public function __construct(
        public $sql = null,
        public array $methods = [],
        public readonly ?object $stateToken = null,
        public $freshState = null,
    ) {
    }
}

/**
 * The registration handle returned by {@see createMiddleware()}: {@see descriptor()} is the underlying
 * {@see MiddlewareDescriptor} (for {@see registerMiddleware()} / {@see use_()}); {@see state()} reads
 * the CURRENT scope's state instance (fresh per scope, v1 `getCurrentContext()`); {@see resetState()}
 * resets it. Mirrors the TS `MiddlewareHandle`.
 */
// @implements GEN-13
final class MiddlewareHandle
{
    /**
     * The handle of one middleware: its descriptor and the access to its state.
     *
     * @param (callable(?Registry):object)|null $stateReader reads the state for a registry (null ⇒ default scope).
     * @param (callable(?Registry):void)|null $stateReset resets the state for a registry.
     */
    // @implements GEN-13
    public function __construct(
        private readonly MiddlewareDescriptor $descriptor,
        private $stateReader = null,
        private $stateReset = null,
    ) {
    }

    /** The underlying descriptor (register via {@see registerMiddleware()} / {@see use_()}). */
    // @implements GEN-13
    public function descriptor(): MiddlewareDescriptor
    {
        return $this->descriptor;
    }

    /**
     * The CURRENT scope's state instance for this middleware (fresh per scope, v1 `getCurrentContext()`).
     * Pass an explicit `$registry` to read THAT registry's copy (the explicit-registry-scope form).
     */
    // @implements MW-2
    public function state(?Registry $registry = null): object
    {
        if ($this->stateReader === null) {
            return new \stdClass();
        }
        return ($this->stateReader)($registry);
    }

    /** Reset this middleware's state in the current (or explicit `$registry`) scope to a fresh copy. */
    // @implements MW-2
    public function resetState(?Registry $registry = null): void
    {
        if ($this->stateReset !== null) {
            ($this->stateReset)($registry);
        }
    }
}

// ── The middleware registry (the ordered stack + per-scope state) ──────────────

/**
 * The ordered middleware stack (Phase D). {@see use()} appends (first-registered = outermost, §order),
 * returning an un-register closure. {@see sqlHooks()} returns the folded-order
 * slice the seam consumes. A {@see Registry} is EITHER the process-global default
 * (app-startup registration) OR a per-scope copy pushed by {@see withMiddlewareScope()} OR an explicit
 * registry a caller builds + threads (the §3-table PHP mechanism) — the two share this class; only
 * their lifetime differs. The process-global default is not a scope and retains NO state
 * (`retainsState: false`): outside a scope a state is fresh per access and retained nowhere (the TS
 * reference / v1 `getCurrentContext()` outside a request, #364). Mirrors the TS `Registry`.
 *
 * @internal
 */
// @implements GEN-13
final class Registry
{
    /** @var list<MiddlewareDescriptor> */
    private array $stack = [];

    /** @var list<callable>|null the SQL-level hooks of {@see $stack}, or null when it changed since. */
    private ?array $sql = null;

    /** @var array<string, list<callable>>|null the method hooks of {@see $stack} by key, or null when it changed since. */
    private ?array $methods = null;

    /**
     * Per-scope STATE instances, keyed by a descriptor's state TOKEN. Because a scope's registry is a
     * COPY ({@see copy()}) that starts with an EMPTY state map, each scope lazily builds its OWN fresh
     * state instance — isolated across scopes (an explicit registry has its own map too). `null` on the
     * process-global registry, which retains no state.
     *
     * @var \SplObjectStorage<object, object>|null
     */
    private ?\SplObjectStorage $states;

    /** @param bool $retainsState `false` only for the process-global registry (it holds no state). */
    // @implements MW-2
    public function __construct(bool $retainsState = true)
    {
        $this->states = $retainsState ? new \SplObjectStorage() : null;
    }

    /**
     * This scope's state for `$token`, lazily created via `$fresh` on first access (v1 getCurrentContext).
     * On a registry that retains no state, a fresh instance per access.
     */
    // @implements MW-2
    public function stateFor(object $token, callable $fresh): object
    {
        if ($this->states === null) {
            return $fresh();
        }
        // offsetExists / offsetSet, not contains / attach: PHP 8.5 deprecates the latter two, and this
        // runs on every scope's first state access — loud on stderr under 8.5, an error under 9 (#260).
        if (!$this->states->offsetExists($token)) {
            $this->states->offsetSet($token, $fresh());
        }
        return $this->states[$token];
    }

    /** Reset `$token`'s state in this scope to a fresh instance (testing convenience). */
    // @implements MW-2
    public function resetStateFor(object $token, callable $fresh): void
    {
        if ($this->states !== null) {
            $this->states[$token] = $fresh();
        }
    }

    /**
     * Register `$mw`. Returns an idempotent un-register closure. The logger of {@see DBModel::setConfig()} stays the last
     * of the stack, so that it wraps the send itself and reports the statements as they are sent.
     */
    // @implements GEN-13
    public function use(MiddlewareDescriptor $mw): callable
    {
        $at = count($this->stack);
        if ($at > 0 && $this->stack[$at - 1]->kept && !$mw->kept) {
            $at--;
        }
        array_splice($this->stack, $at, 0, [$mw]);
        $this->sql = $this->methods = null;
        return function () use ($mw): void {
            $this->remove($mw);
        };
    }

    /** Remove `$mw` (v1 `removeMiddleware`). Returns whether it was present. */
    // @implements GEN-13
    public function remove(MiddlewareDescriptor $mw): bool
    {
        $i = array_search($mw, $this->stack, true);
        if ($i === false) {
            return false;
        }
        array_splice($this->stack, (int) $i, 1);
        $this->sql = $this->methods = null;
        return true;
    }

    /** Drop every registration but the logger of {@see DBModel::setConfig()}. */
    // @implements GEN-13
    public function clear(): void
    {
        $this->stack = array_values(array_filter($this->stack, static fn (MiddlewareDescriptor $mw): bool => $mw->kept));
        $this->sql = $this->methods = null;
    }

    /**
     * The registered descriptors, registration order (index 0 = first = outermost).
     *
     * @return list<MiddlewareDescriptor>
     */
    // @implements GEN-13
    public function all(): array
    {
        return $this->stack;
    }

    /**
     * The SQL-level hooks (registration order), for the {@see MiddlewareChain} fold.
     *
     * @return list<callable(string, list<mixed>, callable):mixed>
     */
    // @implements GEN-13
    public function sqlHooks(): array
    {
        return $this->sql ??= array_values(array_filter(array_map(
            static fn (MiddlewareDescriptor $mw): mixed => $mw->sql,
            $this->stack,
        )));
    }

    /**
     * The SQL hook of the logger of {@see DBModel::setConfig()} alone: what a statement the application's middlewares
     * do not see still goes through.
     *
     * @return list<callable(string, list<mixed>, callable):mixed>
     */
    // @implements CONF-3, MW-1-1
    public function loggerHooks(): array
    {
        return array_values(array_filter(array_map(
            static fn (MiddlewareDescriptor $mw): mixed => $mw->kept ? $mw->sql : null,
            $this->stack,
        )));
    }

    /**
     * The method hooks for `$key` (registration order), for the {@see runMethod()} fold.
     *
     * @return list<callable(mixed, callable, mixed...):mixed>
     */
    // @implements GEN-13
    public function methodHooks(string $key): array
    {
        return $this->methodHooksByKey()[$key] ?? [];
    }

    /**
     * The method hooks by key (registration order) — empty while none is registered, which is the one check a
     * statement leaf makes for them.
     *
     * @return array<string, list<callable>>
     * @internal
     */
    // @implements GEN-13
    public function methodHooksByKey(): array
    {
        if ($this->methods === null) {
            $this->methods = [];
            foreach ($this->stack as $mw) {
                foreach ($mw->methods as $key => $hook) {
                    $this->methods[$key][] = $hook;
                }
            }
        }
        return $this->methods;
    }

    /** A shallow COPY (a scope registry seeded from the current set; the state map is NOT copied). */
    // @implements GEN-13
    public function copy(): Registry
    {
        $r = new Registry();
        $r->stack = $this->stack;
        $r->sql = $this->sql;
        $r->methods = $this->methods;
        return $r;
    }
}

/**
 * The process-global default registry + the per-scope AMBIENT override holder — the PHP analogue of
 * the TS `globalRegistry` + `AsyncLocalStorage<Registry>`. PHP is 1-request-1-process, so a plain
 * process-scoped holder ({@see TxAmbient}-style) is the honest single-threaded equivalent of the ALS:
 * only ONE execution scope is live at a time, and there is no concurrent scope to leak into.
 *
 * @internal
 */
// @implements GEN-13
final class MiddlewareRegistryHolder
{
    private static ?Registry $global = null;
    /** The per-scope override (present ⇒ registration/reads target THIS scope's copy). */
    private static ?Registry $scoped = null;

    /**
     * The process-global default registry (app-startup `registerMiddleware` with no explicit scope).
     * Retains no state.
     */
    // @implements GEN-13
    public static function global(): Registry
    {
        return self::$global ??= new Registry(retainsState: false);
    }

    /** The registry the current execution scope resolves to: the scoped override, else the global. */
    // @implements GEN-13
    public static function current(): Registry
    {
        return self::$scoped ?? self::global();
    }

    /** Pin `$registry` as the scoped ambient override; return the PRIOR override (for symmetric restore). */
    // @implements GEN-13, REQ-1
    public static function setScope(?Registry $registry): ?Registry
    {
        $prev = self::$scoped;
        self::$scoped = $registry;
        return $prev;
    }

    /** Restore a previously-{@see setScope()}'d override (the `finally`-side unwind). */
    // @implements GEN-13, REQ-1
    public static function restoreScope(?Registry $prev): void
    {
        self::$scoped = $prev;
    }
}

/**
 * The registry the current execution scope resolves to: an active {@see withMiddlewareScope()} scope's
 * registry, else the process-global default. The PHP analogue of the TS `currentRegistry()`.
 *
 * @internal
 */
// @implements GEN-13
function currentRegistry(): Registry
{
    return MiddlewareRegistryHolder::current();
}

/**
 * Run `$fn` with an ISOLATED middleware registry pinned as the ambient scope (the PHP single-threaded
 * analogue of the TS `withMiddlewareScope` ALS run). The scope seeds a COPY of the currently-visible
 * registry (so app-wide registrations remain in effect), or, with `$inherit = false`, none of it but the logger; any
 * {@see registerMiddleware()} / per-scope state inside `$fn` mutates ONLY this scope, and the prior
 * ambient registry is restored on exit. Returns `$fn`'s value. It is also the request scope of the
 * connections ({@see ConnectionScope}): the connections its calls check out go back when it ends.
 *
 * NB PHP is 1-request-1-process, so this is NOT concurrency isolation (there are no concurrent scopes
 * to keep apart — see the class doc). It is the "keep the global registry clean for THIS unit of work"
 * mechanism the tests use, and the honest single-threaded equivalent of the ALS scope.
 *
 * @param callable():mixed $fn
 */
// @implements REQ-1, REQ-2, REQ-4
function withMiddlewareScope(callable $fn, bool $inherit = true): mixed
{
    $range = OpenRanges::enter('a request scope');
    $seed = currentRegistry()->copy();
    if (!$inherit) {
        $seed->clear();
    }
    $prev = MiddlewareRegistryHolder::setScope($seed);
    // The request's connection scope ({@see ConnectionScope}); a `Leaves::withTransport` inside joins it.
    $connections = ConnectionScope::open();
    try {
        return $fn();
    } finally {
        if (OpenRanges::leave($range)) {
            MiddlewareRegistryHolder::restoreScope($prev);
        }
        $connections?->close();
    }
}

/**
 * The request / batch scope: `Middleware::run($fn)` runs `$fn` in a scope of its own — the middleware
 * registry is isolated for it and the connections its SQL checks out go back when it ends
 * ({@see withMiddlewareScope()}). A batch wraps each unit of work in it.
 */
// @implements REQ-1, API-1
final class Middleware
{
    /**
     * Run `$fn` in a scope of its own and return its value.
     *
     * @param callable():mixed $fn
     */
    // @implements REQ-1, REQ-4
    public static function run(callable $fn): mixed
    {
        return withMiddlewareScope($fn);
    }
}

/**
 * The LIVE SQL-level middleware stack of the current execution scope — the source
 * {@see Context::ambientChain()} gives its {@see MiddlewareChain}. Resolved at EACH `wrap`, so
 * registration after ctx construction, and a per-scope registry, are both honored. Empty ⇒ the seam
 * is a byte-identical passthrough. The PHP analogue of the TS `activeSqlMiddlewares()`.
 *
 * @return list<callable(string, list<mixed>, callable):mixed>
 * @internal
 */
// @implements GEN-13
function activeSqlMiddlewares(): array
{
    return currentRegistry()->sqlHooks();
}

/**
 * The method hooks of the current execution scope by key — empty while none is registered.
 *
 * @return array<string, list<callable>>
 * @internal
 */
// @implements GEN-13
function activeMethodHooks(): array
{
    return currentRegistry()->methodHooksByKey();
}

// ── Registration surface (v1 `DBModel.use` / native `registerMiddleware` parity) ─

/**
 * **Native `registerMiddleware`** (design §4 "native 側でも登録可"): register a {@see MiddlewareHandle}
 * (or a raw {@see MiddlewareDescriptor}) on the CURRENT scope's registry (the ambient per-scope one
 * inside {@see withMiddlewareScope()}, else the process-global default), OR on an EXPLICIT `$registry`.
 * Returns an un-register closure (v1 `DBModel.use` :414). This is the PHP runtime's own registration
 * API appending to its ctx chain — the shared CHAIN CONTRACT + ORDER, the language's closure body.
 */
// @implements GEN-13, API-1
function registerMiddleware(MiddlewareHandle|MiddlewareDescriptor $mw, ?Registry $registry = null): callable
{
    $descriptor = $mw instanceof MiddlewareHandle ? $mw->descriptor() : $mw;
    return ($registry ?? currentRegistry())->use($descriptor);
}

/**
 * The v1-`DBModel.use`-named alias of {@see registerMiddleware()} (`use` is a PHP keyword, hence the
 * trailing underscore). Register a middleware; returns an un-register closure.
 */
// @implements GEN-13, API-1
function use_(MiddlewareHandle|MiddlewareDescriptor $mw, ?Registry $registry = null): callable
{
    return registerMiddleware($mw, $registry);
}

/**
 * Build a {@see MiddlewareHandle} from a v1-shaped config (v1 `createMiddleware` parity). Each hook
 * body runs with `$this` bound (via {@see \Closure::bindTo()}) to the CURRENT scope's state object (a
 * fresh deep copy of `$config['state']` per scope, v1 `structuredClone` — v1 `getCurrentContext()`).
 * The `execute` hook is adapted from the v1 `(next, sql, params)` order to the seam's `(sql, params,
 * next)` order, so a v1 hook body ports unchanged. Each method hook is `($model, callable $next, mixed
 * ...$args)` with `$this` bound the same way.
 *
 * @param array{
 *   state?: object|array<string,mixed>,
 *   execute?: callable,
 *   find?: callable, findOne?: callable, findById?: callable, count?: callable, create?: callable,
 *   createMany?: callable, update?: callable, updateMany?: callable, delete?: callable, query?: callable,
 * } $config
 */
// @implements GEN-13, API-1
function createMiddleware(array $config): MiddlewareHandle
{
    // A distinct token per descriptor keys its per-scope state in a Registry. The fresh-state factory
    // deep-copies the config's initial state (v1 structuredClone) — an object is cloned recursively,
    // an array is wrapped in a fresh stdClass so hook bodies read `$this->prop`.
    $token = new \stdClass();
    $initial = $config['state'] ?? null;
    $freshState = static function () use ($initial): object {
        if ($initial === null) {
            return new \stdClass();
        }
        if (is_object($initial)) {
            return deepCloneState($initial);
        }
        // An array initial state ⇒ a fresh stdClass with the keys as properties (deep-copied).
        $obj = new \stdClass();
        foreach ($initial as $k => $v) {
            $obj->{$k} = is_object($v) || is_array($v) ? deepCloneState((object) $v) : $v;
        }
        return $obj;
    };

    // The state reader for a given (or current) scope's registry — lazily builds the fresh instance.
    $stateReader = static fn (?Registry $registry): object =>
        ($registry ?? currentRegistry())->stateFor($token, $freshState);
    $stateReset = static function (?Registry $registry) use ($token, $freshState): void {
        ($registry ?? currentRegistry())->resetStateFor($token, $freshState);
    };

    // A hook with `$this` bound to the state, in the scope of the class it is written in. A static closure, or a callable
    // that is not a closure, has no `$this` to bind.
    $withState = static function (callable $hook) use ($stateReader): callable {
        $written = $hook instanceof \Closure ? new \ReflectionFunction($hook) : null;
        $bindable = $written !== null && !$written->isStatic() && str_contains($written->getName(), '{closure');
        return $bindable ? static fn (mixed ...$args): mixed => $hook->bindTo($stateReader(null))(...$args) : $hook;
    };

    // SQL-level hook: adapt v1 (next, sql, params) → seam (sql, params, next).
    $sql = null;
    if (isset($config['execute'])) {
        $userExecute = $withState($config['execute']);
        $sql = static function (string $s, array $p, callable $next) use ($userExecute) {
            // v1 `next(sql, params?)` — a rewrite may omit params (⇒ []).
            $seamNext = static fn (string $ns, ?array $np = null): mixed => $next($ns, $np ?? []);
            return $userExecute($seamNext, $s, $p);
        };
    }

    // Method hooks: `($model, $next, ...$args)` with `$this` bound to the state.
    $methods = [];
    foreach (METHOD_KINDS as $key) {
        if (isset($config[$key])) {
            $methods[$key] = $withState($config[$key]);
        }
    }

    $descriptor = new MiddlewareDescriptor($sql, $methods, $token, $freshState);
    return new MiddlewareHandle($descriptor, $stateReader, $stateReset);
}

/**
 * Run `$core(...$args)` inside the method hooks of `$key` of the current (or explicit `$registry`) scope, the
 * first registered outermost: each is called `($model, $next, ...$args)`, and `$next(...$args)` runs the rest
 * of the chain and then `$core`.
 *
 * @param list<mixed> $args
 */
// @implements GEN-13
function runMethod(string $key, mixed $model, callable $core, array $args, ?Registry $registry = null): mixed
{
    $next = $core;
    $hooks = ($registry ?? currentRegistry())->methodHooks($key);
    for ($i = count($hooks) - 1; $i >= 0; $i--) {
        $hook = $hooks[$i];
        $inner = $next;
        $next = static fn (mixed ...$a): mixed => $hook($model, $inner, ...$a);
    }
    return $next(...$args);
}

/**
 * Recursively deep-copy a state object (the v1 `structuredClone` of the initial state).
 *
 * @internal
 */
// @implements MW-2
function deepCloneState(object $obj): object
{
    $copy = new \stdClass();
    foreach (get_object_vars($obj) as $k => $v) {
        if (is_object($v)) {
            $copy->{$k} = deepCloneState($v);
        } elseif (is_array($v)) {
            $copy->{$k} = array_map(
                static fn ($x) => is_object($x) ? deepCloneState($x) : $x,
                $v,
            );
        } else {
            $copy->{$k} = $v;
        }
    }
    return $copy;
}

// ── D3: the standard Logger middleware (SQL / params / timing) ─────────────────

/** One logged statement: the SQL, its params, and the wall-clock ms `next` took (v1 Logger parity). */
// @implements CONF-3
final class LogEntry
{
    /**
     * One logged statement.
     *
     * @param list<mixed> $params
     * @param float $durationMs wall-clock milliseconds the wrapped `next` (chain remainder + execute) took.
     */
    // @implements CONF-3
    public function __construct(
        public readonly string $sql,
        public readonly array $params,
        public readonly float $durationMs,
    ) {
    }
}

/**
 * The standard **Logger middleware** (design §4): a
 * SQL-level hook that records the SQL, its params, and the wall-clock ms each statement takes. Every
 * statement through the seam — read, write, tx-control, relation-batch — is logged (it is an
 * `execute`-level hook). Register it with {@see registerMiddleware()}. Timing brackets the `$next`
 * call, so it measures the connection execute (chain remainder included), NOT just the record call.
 *
 * The per-scope log history lives on the handle's `state()->entries` (v1
 * `getCurrentContext()->getLogs()`) — a scope-local list; outside a scope no entry is kept. `$sink` is
 * called with each entry as its statement completes; `$now` is an injectable clock (tests). Mirrors the TS `Logger`.
 *
 * @param (callable(LogEntry):void)|null $sink called with each {@see LogEntry} after `next`.
 * @param (callable():float)|null $now injectable millisecond clock (default: `microtime(true)*1000`).
 */
// @implements CONF-3, API-1, MW-5
function Logger(?callable $sink = null, ?callable $now = null): MiddlewareHandle
{
    $clock = $now ?? static fn (): float => microtime(true) * 1000.0;
    $state = new \stdClass();
    $state->entries = [];
    return createMiddleware([
        'state' => $state,
        // `$this` is the per-scope state (isolated log history). Time `$next`, record, re-raise on error.
        'execute' => function (callable $next, string $sql, array $params) use ($clock, $sink): mixed {
            $started = $clock();
            $record = function () use ($clock, $started, $sql, $params, $sink): void {
                $entry = new LogEntry($sql, $params, $clock() - $started);
                $this->entries[] = $entry;
                if ($sink !== null) {
                    $sink($entry);
                }
            };
            try {
                $result = $next($sql, $params);
            } catch (\Throwable $e) {
                $record();
                throw $e;
            }
            $record();
            return $result;
        },
    ]);
}

// ── D3: raw execute / query THROUGH the seam ───────────────────────────────────

/**
 * The raw-statement result: a row list (for a row-returning statement) plus the affected-rows count
 * (mirrors v1 `ExecuteResult { rows, rowCount }` / the TS `RawResult`). A non-row statement resolves
 * `rows: []`.
 */
// @implements API-1
final class RawResult
{
    /**
     * The rows of a raw statement and its affected-row count.
     *
     * @param list<\stdClass> $rows
     */
    // @implements API-1
    public function __construct(
        public readonly array $rows,
        public readonly ?int $rowCount,
    ) {
    }
}

/**
 * Does `$sql` return rows (SELECT / …RETURNING / WITH…SELECT / SHOW / PRAGMA / VALUES / EXPLAIN / TABLE)?
 *
 * @internal
 */
// @implements RAW-2
function returnsRows(string $sql): bool
{
    return preg_match('/^\s*(select|with|show|pragma|values|explain|table)\b/i', $sql) === 1
        || preg_match('/\breturning\b/i', $sql) === 1;
}

/**
 * Is `$sql` certainly read-only — may it go to the reader? Anything not certain takes the write intent:
 * a row lock (FOR UPDATE / FOR NO KEY UPDATE / FOR SHARE / FOR KEY SHARE / LOCK IN SHARE MODE) or an
 * INTO anywhere is a write; a WITH / EXPLAIN statement is read-only only if it carries no insert / update
 * / delete / merge word (a data-modifying CTE writes; EXPLAIN ANALYZE runs the statement); a select /
 * show / pragma / values / table statement is read-only unless it has a RETURNING. Mirrors the TS
 * `isReadOnlyStatement`.
 *
 * @internal
 */
// @implements TX-9-1
function isReadOnlyStatement(string $sql): bool
{
    if (preg_match('/\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b|\block\s+in\s+share\s+mode\b|\binto\b/i', $sql) === 1) {
        return false;
    }
    if (preg_match('/^\s*(with|explain)\b/i', $sql) === 1) {
        return preg_match('/\b(insert|update|delete|merge)\b/i', $sql) !== 1;
    }
    return preg_match('/^\s*(select|show|pragma|values|table)\b/i', $sql) === 1
        && preg_match('/\breturning\b/i', $sql) !== 1;
}

/**
 * May `$sql` be sent once more when the connection broke? Only a read ({@see isReadOnlyStatement()}) that calls no function
 * of the application, whose SQL can be in any condition: the server may have run it, and a function can write. The words the
 * grammar takes a parenthesis after are none, nor are the functions the library counts, numbers and reads lists with. When
 * unsure the answer is no.
 *
 * @internal
 */
// @implements TX-8, TX-16
function isResendableStatement(string $sql): bool
{
    static $words = [
        'all' => 1, 'and' => 1, 'any' => 1, 'array' => 1, 'as' => 1, 'between' => 1, 'by' => 1, 'case' => 1, 'distinct' => 1, 'else' => 1,
        'except' => 1, 'exists' => 1, 'filter' => 1, 'from' => 1, 'group' => 1, 'having' => 1, 'in' => 1, 'intersect' => 1, 'is' => 1,
        'join' => 1, 'lateral' => 1, 'like' => 1, 'limit' => 1, 'not' => 1, 'on' => 1, 'or' => 1, 'over' => 1, 'row' => 1, 'select' => 1,
        'then' => 1, 'union' => 1, 'using' => 1, 'values' => 1, 'when' => 1, 'where' => 1,
        'count' => 1, 'row_number' => 1, 'unnest' => 1, 'json_table' => 1, 'json_array' => 1, 'time' => 1, 'json_unquote' => 1, 'decimal' => 1, 'char' => 1, 'varchar' => 1,
        'cast' => 1, 'datetime' => 1, 'unhex' => 1, 'concat' => 1, 'coercibility' => 1, 'ifnull' => 1,
    ];
    if (!isReadOnlyStatement($sql) || preg_match('~/\*|--|#|;~', $sql) === 1) {
        return false;
    }
    // `COLUMNS (…)` is of JSON_TABLE where it follows a path.
    $text = (string) preg_replace("/' COLUMNS\\(/i", ' IN (', $sql);
    preg_match_all('/(\.\s*)?([\w$\x80-\xff]+|["`\'])\s*\(/', $text, $calls, PREG_SET_ORDER);
    foreach ($calls as [, $dot, $word]) {
        if ($dot !== '' || !isset($words[strtolower($word)])) {
            return false;
        }
    }
    return true;
}

/**
 * Raw `execute(sql, params)` THROUGH the seam (design §4 D3): a registered SQL-level middleware
 * intercepts it, connection routing resolves the connection, and an ambient transaction (if the ctx is
 * tx-scoped) applies — because it is the SAME {@see execute()} / {@see run()} seam the ORM uses, not a
 * direct PDO call. A row-returning statement runs `execute`; a non-returning one runs `run`. A
 * row-returning statement takes the write intent (writer routing / tx connection) unless it is certainly
 * read-only ({@see isReadOnlyStatement()}: `INSERT … RETURNING` and `SELECT … FOR UPDATE` go to the
 * writer); `$write` forces the write intent; `$db` names the connection (null ⇒ the default). Mirrors the TS
 * `rawExecute`.
 *
 * @param list<mixed> $params
 */
// @implements TX-9-1, API-1
function rawExecute(ExecutionContext $ctx, string $sql, array $params = [], bool $write = false, ?string $db = null): RawResult
{
    if (returnsRows($sql)) {
        $rows = execute($ctx, $sql, $params, new StatementIntent($write || !isReadOnlyStatement($sql), $db, false, ReadSpec::byHand()));
        return new RawResult($rows, count($rows));
    }
    try {
        $info = run($ctx, $sql, $params, new StatementIntent(true, $db, false, ReadSpec::byHand()));
    } catch (\Throwable $e) {
        $ctx->ranByHand($sql, failed: true);
        throw $e;
    }
    $ctx->ranByHand($sql);
    return new RawResult([], $info->changes);
}

/**
 * {@see rawExecute()} for a statement whose rows are all it returns, run inside the `query` method hooks of
 * the current (or explicit `$registry`) scope (`$model` is `null`), which may pass another `$sql` / `$params` on.
 *
 * @param list<mixed> $params
 * @return list<\stdClass>
 */
// @implements TX-9-1, API-1
function rawQuery(ExecutionContext $ctx, string $sql, array $params = [], ?Registry $registry = null): array
{
    return runMethod(
        'query',
        null,
        static fn (string $s, array $p): array => rawExecute($ctx, $s, $p)->rows,
        [$sql, $params],
        $registry,
    );
}

/**
 * Take off every middleware registered outside a scope. A scope that is open keeps the ones it started with until it ends.
 * One middleware is taken off by the closure {@see use_()} returned.
 */
// @implements GEN-13, API-1
function clearMiddlewares(): void
{
    MiddlewareRegistryHolder::global()->clear();
}
