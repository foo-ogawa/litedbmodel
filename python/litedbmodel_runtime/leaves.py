"""litedbmodel v2 SCP — the op-INDEPENDENT leaf transport (#141), Python port of ``src/scp/leaves.ts``.

The op-agnostic (NOT per-op) leaves a bc ``python-native`` module calls DIRECTLY, with their declared arguments
in order — the SAME contract the rust/go typed-native runners call (``rust/litedbmodel_runtime/src/leaves.rs``).
A failure is an exception: the generated module applies the node's policy Kind to it.

  - ``query`` (a read), ``write_sql`` (a write: the number of rows written) and ``write_returning`` (a write: the
    rows it wrote) build the statement from its parts (:func:`_statement`), render ``?``→dialect placeholders, bind
    params (a list rides per dialect: sqlite/mysql JSON-encode it for ``json_each``/``JSON_TABLE``, postgres binds the
    array as-is), and run it through the runtime's central execute/run seam on the BOUND execution context — the ONLY
    driver contact. ``opts["guard"]`` is a statement's row cap (:meth:`errors.LimitExceededError.check`). The rows are
    read by the function the generated module gives, once, by the positions of its columns.
  - ``run_sql`` — ``DBModel.execute``: a raw statement through :func:`middleware.raw_execute`, the number of its rows.
  - ``distinct`` / ``tuples`` / ``loaded_many`` — the relation key set and the in-memory grouping (:mod:`grouping`).
  - ``first`` / ``one`` / ``concat`` / ``batches`` / ``now`` / ``date_text`` / ``like_text`` / ``page_count`` / ``json_text`` — the values
    a statement's result or params are made of.

``execute_sql`` and ``write_returning_sql`` give the rows as :class:`~litedbmodel_runtime._rows.WireRows`, or as a list of
dicts where a middleware returned one.

The generated module takes no driver argument, so a statement leaf resolves the execution context and the
dialect from the AMBIENT binding a caller opens with :func:`with_leaf_transport` around its calls (the
python form of go's ``BindLeafTransport`` / rust's ``with_ambient_context``). It is a ``contextvars``
binding: a concurrent scope sees its own, and a generated module's parallel stage runs its workers in a
copy of the caller's context, so they see it too.
"""

from __future__ import annotations

import contextvars
import datetime as _datetime
import functools
import json
import math
import operator
import re
from typing import Any, Callable, Dict, FrozenSet, List, Mapping, Optional, Sequence, Tuple, TypeVar, Union

from .driver import DECIMAL_MARK, laid_out, REWRITE_CACHE_SIZE, Bits, Driver, _ReadSpec, placeholder_positions, rewrite_unquoted_placeholders, run_in_connection_scope, write_scales
from .errors import LimitExceededError
from .exec_context import (
    READ_INTENT,
    WRITE_INTENT,
    ExecutionContext,
    StatementIntent,
    check_write,
    as_context,
    current_context,
)
from .exec_context import read as seam_read
from .exec_context import run as seam_run
from . import relations
from .connection_routing import effective_connection
from ._cast import cast_columns, hex_text, number_text, numeral
from ._rows import wire_rows
from .grouping import distinct_keys, fraction_key, keys_to_match
from .grouping import with_equal_keys as _with_equal_keys
from .middleware import MethodCall, RawResult, WhereCall, active_method_hooks, raw_execute, run_method

# @implements GEN-15
__all__ = [
    "batches",
    "concat",
    "date_text",
    "distinct",
    "first",
    "json_text",
    "hex_text",
    "like_text",
    "now",
    "number_text",
    "numeral",
    "one",
    "page_count",
    "query",
    "render_placeholders",
    "run_in_transaction",
    "run_sql",
    "take_lock",
    "writable",
    "run_with_writer",
    "tuples",
    "firsts",
    "seconds",
    "with_leaf_transport",
    "write_returning",
    "write_sql",
]

# @implements GEN-3
_T = TypeVar("_T")

# The ambient binding the transport resolves: the execution context the statements run on + the dialect
# their placeholders render for. ``None`` outside a :func:`with_leaf_transport` scope.
# @implements REQ-1
_binding: "contextvars.ContextVar[Optional[Tuple[ExecutionContext, str]]]" = contextvars.ContextVar(
    "litedbmodel_leaf_transport", default=None
)


# @implements REQ-1, REQ-2, REQ-4
def with_leaf_transport(driver_or_ctx: Union[Driver, ExecutionContext], dialect: str, fn: Callable[[], _T]) -> _T:
    """Run ``fn`` — calls of a bc ``python-native`` module's entries — with the leaf transport bound to
    ``driver_or_ctx`` (a driver, or an :class:`ExecutionContext` whose routing / middleware / named-DB
    registry then resolve per statement) and ``dialect``. The prior binding is restored on exit, so scopes
    nest. Bind per request with that request's context: the context is the request scope.

    ``fn`` is also the request's CONNECTION scope: per pool, the first statement takes one connection, every
    later statement of ``fn`` (reads, writes, transactions) runs on it in turn, and it returns to the pool
    when ``fn`` ends. Once ``fn`` has used a database's writer (a transaction, :func:`with_writer`, a write
    or DDL), that database's later reads in ``fn`` stay on
    the same writer connection until ``fn`` ends; the next scope starts on the reader. A
    nested ``with_leaf_transport`` (and one inside ``with_middleware_scope``) joins the outer scope.
    SQL outside any scope raises :class:`SqlOutsideScopeError`."""
    token = _binding.set((as_context(driver_or_ctx), dialect))
    try:
        return run_in_connection_scope(fn)
    finally:
        _binding.reset(token)


# The process-wide binding ``DBModel.set_config`` installs: the context + dialect a statement uses when no
# :func:`with_leaf_transport` binding is open around it. ``None`` until ``set_config`` ran.
# @implements CONF-1, CONF-1-1
_process_binding: "Optional[Tuple[ExecutionContext, str]]" = None


# @implements CONF-1, CONF-1-1
def set_process_binding(binding: "Optional[Tuple[ExecutionContext, str]]") -> None:
    """Install (or, with ``None``, clear) the process-wide binding (see :data:`_process_binding`)."""
    global _process_binding
    _process_binding = binding


# @implements CONF-1
def _binding_or_none() -> Optional[Tuple[ExecutionContext, str]]:
    """:func:`_bound`, or ``None`` before the database is configured."""
    return _binding.get() or _process_binding


# @implements CONF-1
def _bound() -> Tuple[ExecutionContext, str]:
    """The binding the statement runs on: the ambient :func:`with_leaf_transport` one, else the process-wide
    one ``DBModel.set_config`` installed. With neither, a LOUD failure naming the line to write."""
    b = _binding_or_none()
    if b is None:
        raise LookupError(
            "litedbmodel: SQL before the database is configured — call DBModel.set_config({...}) once at "
            "start-up (or wrap the call in with_leaf_transport(ctx, dialect, fn))"
        )
    return b


# ── the statement: ``sql`` + its parts, assembled by the transport at execution time ──────────────
#
# Port of ``src/scp/leaves.ts`` ``statementOf`` (the TS reference). Which items of a part remain is per-CALL,
# so the FINAL statement can only be determined here — which is also why the placeholder render runs AFTER
# this. Assembly is a CONCATENATION: the emitter hands over every boundary it put in the statement, so
# nothing here scans the SQL.


# @implements GEN-15
def _statement(sql: str, params: List[Any], parts: Any) -> Optional[Tuple[str, List[Any]]]:
    """The ``(sql, params)`` a statement executes: ``sql``, then for each part its ``lead`` and the ``sql`` of its
    items that are not skipped, joined with its ``join`` (nothing when none is left), then its ``tail``. The
    params follow the text: ``params``, then for each part the ``params`` of its remaining items and its
    ``tailParams``. ``None`` when a ``needed`` part has no item left — the statement is not run."""
    if parts is None:
        return sql, params
    text, bound = sql, list(params)
    for part in parts:
        kept = [item for item in part["items"] if not item["skipped"]]
        if not kept and part["needed"]:
            return None
        if kept:
            text += part["lead"] + part["join"].join(item["sql"] for item in kept)
            for item in kept:
                bound.extend(item["params"])
        text += part["tail"]
        bound.extend(part["tailParams"])
    return text, bound


# @implements SQL-2, COL-3
def _number_text(value: Any) -> Any:
    """A number MySQL would round (a fraction) or read as another (an integer past 64 bits) out of a JSON number, as
    the text it reads exactly; any other value as it is. NaN and the infinities, which it cannot store, stay what no
    JSON text holds, and the statement fails."""
    if isinstance(value, float):
        return float.__repr__(value) if math.isfinite(value) else value
    if isinstance(value, int) and not -(2**63) <= value < 2**63:
        return str(value)
    return value


# @implements SQL-2, COL-3
def _mysql_list(items: Sequence[Any]) -> List[Any]:
    """``items`` with each number of it — an element, or a field or cell of one — as :func:`_number_text` gives it. One
    deeper is part of a document, and stays."""
    number = (int, float)
    return [
        {k: _number_text(v) if isinstance(v, number) else v for k, v in e.items()}
        if isinstance(e, dict)
        else [_number_text(v) if isinstance(v, number) else v for v in e]
        if isinstance(e, (list, tuple))
        else _number_text(e)
        for e in items
    ]


# @implements SQL-2
def _bound_list(p: List[Any], dialect: str) -> str:
    """A list as MySQL and SQLite take it, ONE JSON text (``json_each`` / ``JSON_TABLE``), MySQL's numbers as
    :func:`_number_text` gives them. PostgreSQL takes the array itself (``= ANY($1)``)."""
    text = json.dumps(_mysql_list(p) if dialect == "mysql" else p, separators=(",", ":"), ensure_ascii=False)
    if dialect == "sqlite" and _LONG_RE.search(text) is not None:
        _assert_int64(p)
    return text


# The digits an integer over 64 bits has at least, after what comes before one in the text: the search skips to those. A text may have them too.
# @implements COL-3
_LONG_RE = re.compile(r"[:,\[-][0-9]{19}")


# @implements SQL-2, COL-3
def _assert_int64(items: Sequence[Any]) -> None:
    """Fail on an integer over 64 bits in ``items``, as SQLite does on one bound alone: out of JSON it reads it as a REAL."""
    for e in items:
        for v in e.values() if isinstance(e, dict) else e if isinstance(e, (list, tuple)) else (e,):
            if isinstance(v, int) and not -(2**63) <= v < 2**63:
                raise OverflowError("Python int too large to convert to SQLite INTEGER")


# A list or a dict where one value is taken: PostgreSQL would spread a list into the other values.
# @implements SEC-1, SQL-2
def _assert_one(value: Any) -> None:
    if isinstance(value, (list, tuple, dict)):
        raise TypeError(f"{'an object' if isinstance(value, dict) else 'a list'} is no value of a column")


# @implements SQL-2
@functools.lru_cache(maxsize=REWRITE_CACHE_SIZE)
def _list_places(sql: str) -> FrozenSet[int]:
    """Which of the values of a generated statement of MySQL or SQLite is a list: those read by ``json_each`` / ``JSON_TABLE``."""
    return frozenset(n for n, at in enumerate(placeholder_positions(sql)) if sql.endswith(("json_each(", "JSON_TABLE("), 0, at))


# @implements GEN-15, SQL-1, SQL-2
def _prepared(sql: str, params: List[Any], dialect: str, by_hand: bool = False) -> Tuple[str, List[Any]]:
    """The statement as the driver takes it: the lists laid out (:func:`laid_out`) or encoded (:func:`_bound_list`), and ``?`` rendered for the
    dialect — after the statement is final (CLAUDE.md §2). The lists of SQL written by hand (``by_hand``) are the
    writer's; those of the statements this library writes are where the statement reads one (:func:`_list_places`), and on
    PostgreSQL hold one value in each element."""
    sql, params = laid_out(sql, params)
    if sql.startswith(DECIMAL_MARK):  # while the lists are the values themselves
        sql = write_scales(sql[len(DECIMAL_MARK) :], params)
    if dialect == "postgres":
        # PostgreSQL spreads a list in a list into the values of the other rows, so each element is one value.
        for p in () if by_hand else params:
            if isinstance(p, list):
                for element in p:
                    _assert_one(element)
    elif by_hand:
        params = [_bound_list(p, dialect) if isinstance(p, list) else p for p in params]
    elif places := _list_places(sql):
        params = list(params)
        for n in places:
            if n < len(params) and isinstance(params[n], list):  # the connection gives the ones after them
                params[n] = _bound_list(params[n], dialect)
    return render_placeholders(sql, dialect), params


# @implements RW-1, CRUD-4
def _intent(write: bool, db: Optional[str], spec: Optional[_ReadSpec] = None) -> StatementIntent:
    """The seam INTENT: a write goes to the writer / the tx connection, a read may go to a reader; ``db`` names the
    connection (``None`` ⇒ the default); ``spec`` is how the connection reads the rows (:func:`_read_spec`)."""
    if db is None and spec is None:
        return WRITE_INTENT if write else READ_INTENT
    return StatementIntent(write, db, spec)


# @implements GEN-12, CRUD-4-1
def _read_spec(keys: Optional[Mapping[str, Any]], cast: Optional[Mapping[str, Any]], parts: Any = None, dialect: str = "") -> Optional[_ReadSpec]:
    """How the connection reads the rows of a statement (:class:`~litedbmodel_runtime.driver._ReadSpec`): by ``keys``
    (``_WrittenKeys``), the plan a write on MySQL gives the keys of its rows by, with each read a final statement — a
    read before the write has the last part of the write, its WHERE, between its ``sql`` and its ``tail`` — and with
    the bytes of the ``passthrough`` columns of ``cast`` as they are (:func:`~litedbmodel_runtime._cast.cast_columns`
    makes them base64 text). ``None`` without either."""
    binary = (cast and cast.get("passthrough")) or ()
    if keys is None:
        return _ReadSpec(None, binary) if binary else None
    returning = {**keys, "before": _key_read(keys["before"], parts and parts[-1:], dialect), "after": _key_read(keys["after"], None, dialect), "duplicates": _key_read(keys["duplicates"], None, dialect)}
    return _ReadSpec(returning, binary)


# @implements RW-1
def _active(db: Optional[str]) -> Tuple[ExecutionContext, str]:
    """The context a statement runs on — the AMBIENT tx-scoped one when the leaf runs inside a ``transaction`` on
    the bound context's owner (so every statement of the tx's own database resolves the tx-OWNED connection),
    else the bound one — and the dialect: on a routed context, that of the database ``db`` names (the driver it
    was configured with), else the binding's. A name nothing is registered under is refused where the statement
    is routed. In a transaction of another database than its own (``None``: the default one), and none open on that, a
    statement runs outside any."""
    ctx, dialect = _bound()
    if ctx.routing is None:
        return current_context(ctx) or ctx, dialect
    name = effective_connection(db)
    dialect = ctx.routing.registry.driver_of(name) or dialect
    active = current_context(ctx, name) or ctx
    if active.in_transaction() and effective_connection(active.connection_name) != name:
        active = active.outside_transactions(db)
    return active, dialect


# @implements LIMIT-1, GEN-10, GEN-12
def _shaped(rows: Any, opts: Optional[Mapping[str, Any]]) -> Any:
    """The rows of a statement, checked against its cap (``relation`` ``""`` ⇒ the ``find`` cap) and read as their
    declared column types."""
    if opts is None:
        return rows
    guard = opts["guard"]
    if guard is not None:
        context = "find" if guard["relation"] == "" else "relation"
        LimitExceededError.check(guard["limit"], len(rows), context, guard["model"], guard["relation"] or None)
    cast = opts.get("cast")
    return rows if cast is None else cast_columns(rows, cast)


# ── the method hooks of a statement's kind ──────────────────────────────────────────────────────
#
# ``call`` / ``lead`` / ``at`` / ``params_at`` are the constants the emitter writes at each call site: the operation
# (``"User.find"``; ``""`` on a relation read), the word that joins a condition (`` AND `` / `` WHERE ``), where in
# ``sql`` (in characters) its WHERE ends, and how many of ``params`` the text before ``at`` binds. While no method
# hook is registered, the one thing a leaf does with them is the check of :func:`active_method_hooks`.

# The ``at`` a leaf is called with once the hooks of its statement ran around it: the statement runs as written.
# @implements GEN-13
_HOOKED = -1

# The kinds without a WHERE, and the reads the ``query`` hook runs on (``""`` is a relation read).
# @implements GEN-13
_NO_WHERE = frozenset(("create", "createMany"))
# @implements GEN-13
_QUERY_READS = frozenset(("find", "findOne", ""))


# @implements GEN-13
def _hooked(call: str, lead: str, at: int, params_at: int, sql: str, params: List[Any], keys: Any, opts: Any, leaf: Callable[..., Any]) -> Any:
    """Run the statement inside the method hooks of its kind (none on a relation read), each called ``(model, next,
    method)`` with the model's name and the operation's :class:`MethodCall`: the innermost ``next`` runs
    ``leaf(model, kind, sql, params, keys, opts)`` with the values the hooks set and the conditions they added to ``method``
    and returns the number of rows it wrote or returned — on ``count``, the count. What ``leaf`` returned, or the rows a
    hook gave in place of it, or ``None`` when a hook did not call ``next`` and gave none."""
    # `User.create:id,name;name=0`: the model with the kind, the columns of the model, and where the values it writes are.
    operation, _, named = call.partition(":")
    columns, _, places = named.partition(";")
    model, _, kind = operation.rpartition(".")
    method = (MethodCall if kind in _NO_WHERE else WhereCall)(columns, operation, places, params, opts and opts["parts"], leaf is _hooked_write)
    out: List[Any] = []

    def statement(*_: Any) -> int:
        s, (p, k, o) = sql, method._statement(keys, opts)
        if method.conditions:
            s, p, k, o = _with_conditions(method.conditions, lead, at, params_at, s, p, k, o)
        out.append(leaf(model, kind, s, p, k, o))
        if isinstance(out[-1], int):
            return out[-1]
        method._gave(out[-1])
        return int(one(list(out[-1]))["count"]) if kind == "count" else len(out[-1])

    if kind:
        run_method(kind, model, statement, (method,))
    else:
        statement()
    given = method._given_rows()
    return given if given is not None else out[-1] if out else None


# @implements GEN-13
def _with_conditions(conditions: Sequence[Tuple[str, Sequence[Any]]], lead: str, at: int, params_at: int, sql: str, params: List[Any], keys: Any, opts: Any) -> Tuple[str, List[Any], Any, Any]:
    """The statement with ``conditions`` in its WHERE, joined with ``AND``: the items of its last part when it has
    parts; else at ``at`` after ``lead``, their params after the first ``params_at``. On MySQL, the read of the keys
    before the write ends where the write's WHERE does, so it takes them at its end."""
    parts = opts and opts["parts"]
    if parts:
        last = parts[-1]
        items = [*last["items"], *({"sql": c, "params": list(ps), "skipped": False} for c, ps in conditions)]
        return sql, params, keys, {**opts, "parts": [*parts[:-1], {**last, "items": items}]}
    text = lead + " AND ".join(c for c, _ in conditions)
    added = [p for _, ps in conditions for p in ps]
    if keys is not None and keys["before"] is not None:
        before = keys["before"]
        keys = {**keys, "before": {**before, "sql": before["sql"] + text, "params": [*before["params"], *added]}}
    return sql[:at] + text + sql[at:], [*params[:params_at], *added, *params[params_at:]], keys, opts


# @implements GEN-13
def _hooked_read(model: str, kind: str, sql: str, params: List[Any], _keys: Any, opts: Any) -> Any:
    """The read of :func:`_hooked`: after ``find`` / ``findOne`` and on a relation read, inside the ``query``
    hooks, which see the statement as it is built and may pass another one on."""
    if kind not in _QUERY_READS:
        return execute_sql(sql, params, ".query:" if kind == "query" else "", "", _HOOKED, 0, opts)
    stmt = _statement(sql, params, opts and opts["parts"])
    if stmt is None:
        return []
    built = opts and {**opts, "parts": None}
    return run_method("query", model or None, lambda s, p: execute_sql(s, p, "", "", _HOOKED, 0, built), list(stmt))


# @implements GEN-13
def _hooked_write(_model: str, _kind: str, sql: str, params: List[Any], _keys: Any, opts: Any) -> int:
    return write_sql(sql, params, "", "", _HOOKED, 0, opts)


# @implements GEN-13
def _hooked_write_returning(_model: str, _kind: str, sql: str, params: List[Any], keys: Any, opts: Any) -> Any:
    return write_returning_sql(sql, params, keys, "", "", _HOOKED, 0, opts)


# @implements GEN-15, RW-1, LIMIT-1
def execute_sql(sql: str, params: List[Any], call: str = "", lead: str = "", at: int = 0, params_at: int = 0, opts: Optional[Mapping[str, Any]] = None) -> Any:
    """The ``executeSQL`` leaf, a READ: build the statement from ``sql`` and ``opts["parts"]``, run it through the
    central execute seam and return its rows. ``call`` / ``lead`` / ``at`` / ``params_at`` are the method hooks'
    constants (:func:`_hooked`). A driver failure raises :class:`~litedbmodel_runtime.errors.SqlFailure`."""
    if active_method_hooks() and at != _HOOKED:
        rows = _hooked(call, lead, at, params_at, sql, params, None, opts, _hooked_read)
        return [] if rows is None else rows
    if opts is None:
        db = spec = None
    else:
        db, spec = opts["db"], _read_spec(None, opts.get("cast"))
    active, dialect = _active(db)
    stmt = _statement(sql, params, opts and opts["parts"])
    if stmt is None:
        return []
    text, bound = _prepared(stmt[0], stmt[1], dialect, ".query:" in call)  # a read of query()
    return _shaped(seam_read(active, text, bound, _intent(False, db, spec)), opts)


# @implements GEN-15, GEN-17
def query(sql: str, params: List[Any], call: str, lead: str, at: int, params_at: int, opts: Optional[Mapping[str, Any]], fields: Mapping[str, Any], read: Callable[[Sequence[Sequence[Any]], List[Optional[int]]], List[_T]]) -> List[_T]:
    """The ``query`` leaf, a READ whose rows ``read`` makes the declared classes of: :func:`execute_sql`, and then
    ``read``, once, with the rows and the position of each of ``fields["columns"]`` in them (``None``: the statement has
    no such column). A list the statement does not give, a relation read after it, is empty: :func:`attach` fills it
    in."""
    return _made(execute_sql(sql, params, call, lead, at, params_at, opts), opts, fields, read)


# @implements REL-8
def query_rows(sql: str, params: List[Any], call: str, lead: str, at: int, params_at: int, opts: Optional[Mapping[str, Any]], fields: Mapping[str, Any], read: Callable[[Sequence[Sequence[Any]], List[Optional[int]]], List[_T]]) -> List[_T]:
    """The ``queryRows`` leaf: :func:`query` for rows with relations, which share what they were read as for
    :func:`related`."""
    return _made(execute_sql(sql, params, call, lead, at, params_at, opts), opts, fields, read, True)


# @implements REL-8
def loaded_one_keyed(parent: Any, name: str, children: List[Any], key: Any) -> Any:
    """The ``loadedOneKeyed`` leaf: the relation of the one row a method read, whose key is ``key``."""
    relations.loaded(parent, name, children, None, [] if key is None else [key])
    return parent


# @implements REL-8
def loaded_many_keyed(parents: List[_T], name: str, children: List[Any], child_keys: List[Any], keys: List[Any]) -> List[_T]:
    """The ``loadedManyKeyed`` leaf: the relation of the rows a method read together, for ``keys``. ``child_keys`` is the key
    each child is of."""
    if parents:
        relations.loaded(parents[0], name, children, child_keys, keys)
    return parents


# @implements REL-8
def held(row: Any, name: str, key: Any, fields: Any, read: Any) -> List[Any]:
    """The ``held`` leaf: the children a method has read for ``row``, which are made already."""
    return relations.held(row, name, key)


# @implements REL-8, REL-6, REL-5
def related(row: Any, name: str, columns: Sequence[str], key: Any, read: Callable[[List[Any]], List[Any]], child_key: Callable[[Any], Any], equal: Any = None) -> List[Any]:
    """The children ``row`` has in the relation ``name`` (:func:`~litedbmodel_runtime.relations.related`)."""
    return relations.related(row, name, columns, key, read, child_key, _transaction, equal)


def _transaction() -> Any:
    """The transaction the caller is in, if any."""
    binding = _binding.get() or _process_binding
    ctx = binding and current_context(binding[0])
    return ctx if ctx is not None and ctx.in_transaction() else None


def _made(rows: Any, opts: Optional[Mapping[str, Any]], fields: Mapping[str, Any], read: Callable[[Sequence[Sequence[Any]], List[Optional[int]]], List[_T]], join: bool = False) -> List[_T]:
    """The rows of a statement as ``read`` makes them (:func:`query`)."""
    found = wire_rows(rows)
    if not found.rows:
        return []
    width = len(found.names)
    of = {name: i for i, name in enumerate(found.names)}
    pos = [of.get(name, width if _is_row_list(kind) else None) for name, kind in fields["columns"]]
    # A column of PostgreSQL or MySQL has one type. A row of SQLite has a type for each value, and a middleware gives any.
    each = found is not rows or _active(opts and opts["db"])[1] == "sqlite"
    values = _typed(found.rows, pos, fields, each)
    made = read([(*row, ()) for row in values] if width in pos else values, pos)
    if not join or len(made) < 2:  # a row read alone gets its group when it first uses a relation
        return made
    return relations.joined(made, values, {name: i for (name, _), i in zip(fields["columns"], pos)})


# @implements COL-8-1
_CLASSES = {"int": int, "float": float, "bool": bool, "string": str}


# @implements COL-8-1
def _typed(rows: Sequence[Sequence[Any]], pos: Sequence[Optional[int]], fields: Mapping[str, Any], each: bool) -> Sequence[Sequence[Any]]:
    """``rows``, whose values are of the types ``fields`` declares; the first one that is not fails. An integer is a float
    too, and a whole float an integer. Without ``each``, the first value of a column says what the column has."""
    for (name, kind), at in zip(fields["columns"], pos):
        scalar = _own(kind)
        if at is None:
            continue
        if type(scalar) is dict:
            rows = _typed_lists(rows, at, fields["model"], name, _own(scalar.get("list")))
            continue
        want = _CLASSES.get(scalar)
        if want is None:
            continue
        values = map(operator.itemgetter(at), rows)
        found = {*map(type, values)} if each else {type(next((v for v in values if v is not None), None))}
        if found <= {want, _NONE}:
            continue
        rows = [list(row) for row in rows]
        for row in rows:
            row[at] = _as(want, scalar, row[at], fields["model"], name)
    return rows


# @implements COL-8-1
def _own(kind: Any) -> Any:
    """A type as ``fields`` has it, without its null."""
    return kind.get("nullable", kind) if type(kind) is dict else kind


# @implements COL-8-1
def _as(want: type, scalar: str, v: Any, model: str, field: str) -> Any:
    """``v`` as a ``want``, or ``None``."""
    if type(v) is want or v is None:
        return v
    if isinstance(v, Bits):
        if want is str:
            return str(v)
        if type(v) is Bits and (want is int or (want is bool and len(v) == 1)):
            return want(int(v, 2))
        raise _TypeMismatch(model, field, scalar, str(v))
    if (want is float and type(v) is int) or (want is int and type(v) is float and v.is_integer()):
        return want(v)
    # A sum of PostgreSQL and MySQL is a decimal: the digits of an integer are one.
    if want is int and type(v) is str and _DIGITS.fullmatch(v) and -(2**63) <= int(v) < 2**63:
        return int(v)
    raise _TypeMismatch(model, field, scalar, v)


# @implements COL-8-1
def _typed_lists(rows: Sequence[Sequence[Any]], at: int, model: str, field: str, scalar: Any) -> Sequence[Sequence[Any]]:
    """``rows``, whose cell ``at`` is a list of ``scalar``: each element as :func:`_typed` has a value. SQLite and MySQL have no
    arrays: the cell is the text of a JSON list."""
    scalar = _own(scalar)
    want = _CLASSES.get(scalar) if type(scalar) is str else None
    if want is None:
        return rows
    out = []
    for row in rows:
        v = row[at]
        if v is not None and type(v) is not list:
            if (v := _json_list(v)) is None:
                raise _TypeMismatch(model, field, "list", row[at])
            row = [*row]
            row[at] = v
        if v and not {*map(type, v)} <= {want, _NONE}:
            row = [*row]
            row[at] = [_as(want, scalar, _element(want, x), model, f"{field}[{i}]") for i, x in enumerate(v)]
        out.append(row)
    return out


# @implements COL-8
def _json_list(v: Any) -> Optional[List[Any]]:
    """The JSON list ``v`` is the text of, or ``None``."""
    try:
        items = json.loads(v) if type(v) is str else None
    except ValueError:
        return None
    return items if type(items) is list else None


# @implements COL-8
def _element(want: type, x: Any) -> Any:
    """An element of a list: PostgreSQL gives a NUMERIC as its text."""
    return float(x) if want is float and type(x) is str and _NUMBER.fullmatch(x) else x


# @implements COL-8
_NUMBER = re.compile(r"-?\d+(\.\d+)?|NaN|-?Infinity")
# @implements COL-8-1
_NONE = type(None)
# @implements COL-9
_DIGITS = re.compile("-?[0-9]{1,19}")


# @implements COL-8-1
class _TypeMismatch(Exception):
    """A value of another type than its column declares, as the generated code takes it."""

    code = "TYPE_MISMATCH"

    # @implements COL-8-1
    def __init__(self, model: str, field: str, expected: str, v: Any) -> None:
        kind = {bool: "boolean", int: "number", float: "number", str: "string", list: "array"}.get(type(v), "object")
        super().__init__(f"{model}: {field}: expected {expected}, got {kind}")
        raw = v if isinstance(v, str) else json.dumps(v, ensure_ascii=False, separators=(",", ":"), default=str)
        self.detail = {"kind": "typeMismatch", "model": model, "field": field, "expectedType": expected, "actualWireType": kind, "rawValue": raw}


def _is_row_list(kind: Any) -> bool:
    return type(kind) is dict and type(of := kind.get("list")) is dict and "model" in of


# @implements TX-9, GEN-15
def write_sql(sql: str, params: List[Any], call: str = "", lead: str = "", at: int = 0, params_at: int = 0, opts: Optional[Mapping[str, Any]] = None) -> int:
    """The ``writeSQL`` leaf: run the write through the central run seam and return the number of rows it wrote."""
    if active_method_hooks() and at != _HOOKED:
        return _hooked(call, lead, at, params_at, sql, params, None, opts, _hooked_write) or 0
    db = opts and opts["db"]
    active, dialect = _active(db)
    check_write(active, "WRITE")
    stmt = _statement(sql, params, opts and opts["parts"])
    if stmt is None:
        return 0
    text, bound = _prepared(stmt[0], stmt[1], dialect)
    return seam_run(active, text, bound, _intent(True, db)).changes


# @implements CRUD-4-1
def write_returning_sql(sql: str, params: List[Any], keys: Optional[Mapping[str, Any]], call: str = "", lead: str = "", at: int = 0, params_at: int = 0, opts: Optional[Mapping[str, Any]] = None) -> Any:
    """The ``writeReturningSQL`` leaf: run the write through the row seam and return the rows it wrote — those of its
    RETURNING (``keys`` is ``None``), or what ``keys`` (``_WrittenKeys``) says on MySQL, which has no RETURNING."""
    if active_method_hooks() and at != _HOOKED:
        rows = _hooked(call, lead, at, params_at, sql, params, keys, opts, _hooked_write_returning)
        return [] if rows is None else rows
    if opts is None:
        db = parts = cast = None
    else:
        db, parts, cast = opts["db"], opts["parts"], opts.get("cast")
    active, dialect = _active(db)
    check_write(active, "WRITE")
    stmt = _statement(sql, params, parts)
    if stmt is None:
        return []
    text, bound = _prepared(stmt[0], stmt[1], dialect)
    return _shaped(seam_read(active, text, bound, _intent(True, db, _read_spec(keys, cast, parts, dialect))), opts)


# @implements CRUD-4-1
def write_returning(sql: str, params: List[Any], keys: Optional[Mapping[str, Any]], call: str, lead: str, at: int, params_at: int, opts: Optional[Mapping[str, Any]], fields: Mapping[str, Any], read: Callable[[Sequence[Sequence[Any]], List[Optional[int]]], List[_T]]) -> List[_T]:
    """The ``writeReturning`` leaf: :func:`write_returning_sql`, whose rows ``read`` makes the declared classes of, as those
    of :func:`query`."""
    return _made(write_returning_sql(sql, params, keys, call, lead, at, params_at, opts), opts, fields, read)


# @implements CRUD-4-1
def _key_read(read: Optional[Mapping[str, Any]], parts: Any, dialect: str) -> Optional[Dict[str, Any]]:
    """``read`` (``_KeyRead``) as the statement it runs: ``sql``, ``parts``, then ``tail``, its params bound as the
    write's are (:func:`_prepared`)."""
    if read is None:
        return None
    sql, params = _statement(read["sql"], read["params"], parts)  # the write ran, so its parts are not left out
    text, bound = _prepared(sql + read["tail"], params, dialect)
    return {"sql": text, "params": bound}


# @implements TX-9-1, RAW-2
def execute_raw(sql: str, params: Sequence[Any], db: Optional[str] = None) -> RawResult:
    """The statement of :meth:`DBModel.execute`, through :func:`middleware.raw_execute`."""
    active, dialect = _active(db)
    text, bound = _prepared(sql, params, dialect, True)
    return raw_execute(active, text, bound, db=db)


# @implements GEN-4, TX-9
def writable(call: str, db: Optional[str] = None) -> int:
    """The ``writable`` leaf: it fails where a write does, outside a transaction."""
    check_write(_active(db)[0], "WRITE")
    return 0


# @implements GEN-4, CRUD-9
def take_lock(sql: str, db: Optional[str] = None) -> int:
    """The ``takeLock`` leaf: it runs ``sql``, which takes the lock a read of SQLite asks for, inside a transaction."""
    active, _ = _active(db)
    return seam_run(active, sql, (), _intent(True, db)).changes if active.in_transaction() or active.caller_transaction() else 0


# @implements TX-9-1
def run_sql(sql: str, params: List[Any], db: Optional[str] = None) -> int:
    """The ``runSQL`` leaf (``DBModel.execute`` in a declaration): the number of its rows, which it drops."""
    return execute_raw(sql, params, db).row_count


# The ``options`` record of the ``transaction`` leaf → the ``DBModel.transaction`` option fields it sets (an
# absent record, or a ``None`` field, keeps the default).
# @implements GEN-3, TX-10
_TX_OPTION_FIELDS = (
    ("retryOnError", "retry_on_error"),
    ("retryLimit", "retry_limit"),
    ("retryDuration", "retry_duration"),
    ("rollbackOnly", "rollback_only"),
)


# @implements GEN-3, TX-10
def run_in_transaction(body: Callable[[], _T], db: Optional[str] = None, options: Optional[Mapping[str, Any]] = None) -> _T:
    """The ``transaction`` leaf: ``DBModel.transaction`` on the connection named ``db`` (``None`` ⇒ the default)
    with the options the record sets, returning what ``body`` returns. A failure of ``body`` is raised as it is."""
    from .dbmodel import DBModel

    fields = {} if options is None else {f: options[k] for k, f in _TX_OPTION_FIELDS if options.get(k) is not None}
    return DBModel.transaction(body, fields, db=db)


# @implements GEN-3, RW-3
def run_with_writer(body: Callable[[], _T], db: Optional[str] = None) -> _T:
    """The ``withWriter`` leaf: ``with_writer`` of the connection named ``db`` (``None`` ⇒ the default), returning
    what ``body`` returns."""
    from .connection_routing import with_writer

    return with_writer(body, db)


# @implements REL-1
def distinct(keys: List[Any]) -> List[Any]:
    """The ``distinct`` leaf: the keys, each once, without ``None``."""
    return distinct_keys(keys)


# @implements REL-1
def with_equal_keys(children: List[Any], child_keys: List[Any], asked: List[Any], equal: List[Any]) -> List[Dict[str, Any]]:
    """The ``withEqualKeys`` leaf: ``{a, b}``, each child after its key (:func:`~litedbmodel_runtime.grouping.with_equal_keys`). One without
    a key is of none."""
    found, keys = _with_equal_keys(children, child_keys, asked, equal)
    return [{"a": key, "b": child} for key, child in zip(keys, found) if key is not None]


# @implements REL-1
def tuples(keys: List[Any]) -> str:
    """The ``tuples`` leaf: composite keys as a statement takes them, the JSON list of their tuples. A key of more than
    two values is a pair whose ``b`` is one."""
    return _bound_list(_tuples(keys), "")


def firsts(keys: List[Any]) -> List[Any]:
    """The ``firsts`` leaf: the first value of each composite key, the array of a column as PostgreSQL takes them."""
    return [key.a for key in keys]


def seconds(keys: List[Any]) -> List[Any]:
    """The ``seconds`` leaf: the second value of each composite key, a pair of a key of more than two values."""
    return [key.b for key in keys]


def _tuples(keys: List[Any]) -> List[List[Any]]:
    if keys and hasattr(keys[0].b, "a"):
        return [[key.a, *rest] for key, rest in zip(keys, _tuples([key.b for key in keys]))]
    return [[key.a, key.b] for key in keys]


# ── the value leaves ──────────────────────────────────────────────────────────


# @implements GEN-17
def first(rows: List[Any]) -> Any:
    """The ``first`` leaf: the first row, or ``None`` when there is none."""
    return rows[0] if rows else None


# @implements GEN-4
def one(rows: Any) -> Any:
    """The ``one`` leaf: the first row; with none, :class:`IndexError`."""
    row = first(rows)
    if row is None:
        raise IndexError("the statement returned no row")
    return row


# @implements CRUD-7, REL-5, CRUD-8
def concat(lists: List[Any]) -> Any:
    """The ``concat`` leaf: the rows of every list, one list after another; ONE list is returned as it is (no
    copy), none is ``[]``."""
    if len(lists) == 1:
        return lists[0]
    return [row for rows in lists for row in rows]


# @implements CRUD-8, GEN-4
def batches(rows: List[Any], by: List[int], size: int) -> List[Dict[str, Any]]:
    """The ``batches`` leaf: ``rows`` in runs of ``size`` (``0`` ⇒ one run), each split by ``by``, a number for each row, in
    the order they first appear: ``{a, b}``, the first row of each, and its rows. A negative number splits with its
    neighbours only."""
    out: List[Dict[str, Any]] = []
    step = size if size > 0 else max(len(rows), 1)
    for i in range(0, len(rows), step):
        groups: Dict[Any, List[Any]] = {}
        at, last = 0, 0
        for row, n in zip(rows[i : i + step], by[i : i + step]):
            at, last = at + (n < 0 and n != last), n
            # Before any negative number, the number is the key: no tuple is made for a row.
            groups.setdefault((n, at) if at else n, []).append(row)
        out.extend({"a": run[0], "b": run} for run in groups.values())
    return out


# @implements GEN-4-1
def now() -> str:
    """The ``now`` leaf: the current time in UTC, as ISO 8601 text with milliseconds and ``Z``."""
    d = _datetime.datetime.now(_datetime.timezone.utc)
    return d.strftime("%Y-%m-%dT%H:%M:%S.") + f"{d.microsecond // 1000:03d}Z"


# @implements GEN-4-1, SEC-4
def date_text(time: str, form: str) -> str:
    """The ``dateText`` leaf: ``time`` (ISO 8601 text) as ``localDate`` / ``utcDate`` (``YYYY-MM-DD``) or
    ``localTime`` (``YYYY-MM-DD HH:MM:SS.mmm``)."""
    try:
        d = _datetime.datetime.fromisoformat(time.replace("Z", "+00:00"))
    except ValueError:
        raise ValueError("litedbmodel dateText: expected ISO 8601 text, got a string of another form") from None
    if form == "utcDate":
        return d.astimezone(_datetime.timezone.utc).strftime("%Y-%m-%d")
    local = d.astimezone()
    if form == "localDate":
        return local.strftime("%Y-%m-%d")
    if form == "localTime":
        return local.strftime("%Y-%m-%d %H:%M:%S.") + f"{local.microsecond // 1000:03d}"
    raise ValueError(f"litedbmodel dateText: unknown form {form!r}")


# @implements COND-3
def page_count(clause: str, count: int) -> int:
    """The ``pageCount`` leaf: ``count``, the value of a ``LIMIT`` or an ``OFFSET`` (``clause``): a negative one fails,
    before its statement is sent."""
    if count < 0:
        raise ValueError(f"{clause} must be a non-negative integer (got number)")
    return count


# @implements COND-4
def like_text(text: str, front: bool, back: bool) -> str:
    """The ``likeText`` leaf: ``\\`` before each ``%``, ``_`` and ``\\``, then ``%`` before it when ``front`` and after
    it when ``back``."""
    escaped = text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return ("%" if front else "") + escaped + ("%" if back else "")


# @implements GEN-12-3, GEN-12-4
def json_text(value: Any, omit: str) -> str:
    """The ``jsonText`` leaf: ``value`` as the text of a JSON document, without the fields of ``omit`` (paths, joined with
    ``,``) that are ``None``. The generated module made ``value`` for this call, so they are taken out of it."""
    if omit:
        for path in omit.split(","):
            _omit(value, path)
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


# @implements GEN-12-3, GEN-12-4
def _omit(value: Any, path: str) -> None:
    if isinstance(value, list):
        for item in value:
            _omit(item, path)
    elif value is not None:
        name, _, rest = path.partition(".")
        if rest:
            _omit(value.get(name), rest)
        elif value.get(name, "") is None:
            del value[name]


# ── Render-layer placeholder resolution ──────────────────────────────
#
# ``?`` is rewritten to the dialect's placeholder form once the statement is final: its parts, the dynamic (SKIP) WHERE
# among them, are assembled first (CLAUDE.md §2).


# @implements SQL-1, GEN-15
def render_placeholders(sql: str, dialect_name: str) -> str:
    """Render each placeholder ``?`` → the dialect placeholder form: PG ``$N``, MySQL/SQLite keep ``?``.

    Byte-for-byte port of the TS ``renderPlaceholders``: PostgreSQL rewrites each ``?`` to ``$1,
    $2, …`` left-to-right, skipping any ``?`` that is text (``driver.placeholder_positions``). MySQL/SQLite
    leave the text unchanged.
    """
    if dialect_name != "postgres":
        return sql
    return _numbered(sql)


# @implements SQL-1
@functools.lru_cache(maxsize=REWRITE_CACHE_SIZE)
def _numbered(sql: str) -> str:
    return rewrite_unquoted_placeholders(sql, lambda n: f"${n}")
