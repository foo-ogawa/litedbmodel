<?php

declare(strict_types=1);

namespace LiteDbModel\Runtime;

/**
 * What the calls of a bc `php-native` module run on.
 *
 * The generated module takes no driver argument: its statements ({@see Rt}) resolve the execution context and the
 * dialect from the AMBIENT binding a caller opens with {@see Leaves::withTransport()} around its calls (the
 * php form of go's `BindLeafTransport` / rust's `with_ambient_context`; one request = one php process, so a
 * static slot is the request scope). A transaction open on the bound context's owner
 * ({@see currentContext()}) comes first, so every statement inside a `withTransaction` scope of the tx's own
 * database runs on the tx-OWNED connection (a statement naming a DIFFERENT database is rejected); outside a tx it
 * is the bound context.
 */
final class Leaves
{
    /**
     * Run `$fn` — calls of a generated module's entries — with the transport bound to `$driverOrCtx` (a raw
     * `\PDO`, or an {@see ExecutionContext} whose routing / middleware / named-DB registry then resolve per
     * statement) and `$dialect`. The prior binding is restored on exit, so scopes nest.
     *
     * @template T
     * @param callable(): T $fn
     * @return T
     */
    public static function withTransport(\PDO|ExecutionContext $driverOrCtx, string $dialect, callable $fn): mixed
    {
        $priorCtx = Rt::$ctx;
        $priorDialect = Rt::$dialect;
        $priorReadOnly = Rt::$readOnly;
        Rt::$ctx = Context::of($driverOrCtx);
        Rt::$dialect = $dialect;
        Rt::$readOnly = Rt::$ctx->readOnly();
        try {
            return $fn();
        } finally {
            Rt::$ctx = $priorCtx;
            Rt::$dialect = $priorDialect;
            Rt::$readOnly = $priorReadOnly;
        }
    }
}
