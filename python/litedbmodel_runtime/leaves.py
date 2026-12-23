"""litedbmodel v2 SCP — the op-INDEPENDENT leaf transport (#141), Python port of ``src/scp/leaves.ts``.

The three op-agnostic (NOT per-op) leaves a bc ``python-native`` module calls DIRECTLY, each with ONE
payload (port name → value) — the SAME contract the rust/go typed-native runners call
(``rust/litedbmodel_runtime/src/leaves.rs`` ``execute_sql``/``pluck_keys``/``group_children``). A failure
is an exception: the generated module applies the node's policy Kind to it. Python's native value model is
the plain ``dict`` record, so there is NO ``WireValue`` conversion — the wire IS the dict.

  - ``execute_sql`` — the SOLE SQL transport: render ``?``→dialect placeholders, bind params (an array
    param — a relation key set from ``pluck_keys`` or a batch record set — rides per dialect:
    sqlite/mysql JSON-encode it for ``json_each``/``JSON_TABLE``, postgres binds the array as-is), and run
    it through the runtime's central execute/run seam (:func:`exec_context.execute` /
    :func:`exec_context.run`) on the BOUND execution context — the ONLY driver contact. Everything besides
    the statement rides in the OPTIONAL ``opts`` control record (absent ⇒ a plain read):
    ``opts["guard"]`` is the RELATION runaway cap of a guarded relation child fetch (absent/None ⇒
    uncapped), asserted against the raw rows HERE (:meth:`errors.LimitExceededError.check`) because past
    ``group_children`` the graph is already nested. A non-returning write returns a one-row
    ``[{changes, lastInsertRowid}]`` summary so the leaf output shape is uniform (a list of rows).
  - ``pluck_keys`` — rows + the ordered key-column TUPLE → the deduped, non-null batch key set
    (single-key → a flat scalar array; composite → an array-of-tuples). Delegates the dedupe to the shared
    grouping core (:func:`grouping.dedupe_key_tuples`) — the SAME SSoT every relation consumer uses.
  - ``group_children`` — parents + flat children → each parent with its children nested under ``into``
    per cardinality. Delegates to the shared grouping core (:func:`grouping.group_by_key` /
    :func:`grouping.attach_to_parent`) — the SAME SSoT, no duplicated grouping.

:mod:`litedbmodel_runtime.rt` runs a statement from plain arguments over the same scope and the same
connections; both share :func:`bind_statement` and :func:`dynamic_where`.

The generated module takes no driver argument, so ``execute_sql`` resolves the execution context and the
dialect from the AMBIENT binding a caller opens with :func:`with_leaf_transport` around its calls (the
python form of go's ``BindLeafTransport`` / rust's ``with_ambient_context``). It is a ``contextvars``
binding: a concurrent scope sees its own, and a generated module's parallel stage runs its workers in a
copy of the caller's context, so they see it too.
"""

from __future__ import annotations

import json
from typing import Any, Callable, Dict, List, Mapping, Sequence, Tuple

from .dialect import to_dollar_placeholders
from .errors import LimitExceededError
from .exec_context import (
    Scope,
    StatementIntent,
    check_write_allowed,
    current_scope,
    with_leaf_transport,
)
from .exec_context import execute as seam_execute
from .exec_context import run as seam_run
from .grouping import attach_to_parent, dedupe_key_tuples, group_by_key

__all__ = ["execute_sql", "group_children", "pluck_keys", "render_placeholders", "with_leaf_transport"]

def bound_scope() -> Scope:
    """The ambient scope, or a LOUD failure when no leaf transport is bound in it: a statement with no
    execution context has no connection to run on, and there is nothing else to fall back to."""
    scope = current_scope()
    if scope.ctx is None:
        raise LookupError(
            "scp leaf: a statement ran with no bound execution context — call the generated entry inside "
            "with_leaf_transport(ctx, dialect, fn)"
        )
    return scope


# ── the DYNAMIC (SKIP) WHERE: assembled by the transport, at execution time ────────────────────
#
# Port of ``src/scp/leaves.ts`` ``assembleDynamicWhere`` (the TS reference). A SKIP predicate's presence
# is per-CALL, so the FINAL statement can only be determined here — which is also why the placeholder
# render runs AFTER this. A statement with no optional predicate carries no plan and never reaches this
# code.
#
# Assembly is a CONCATENATION: the emitter's SELECT builder is what puts the WHERE in the statement, so
# it hands the boundary over on the plan — the ``sql`` port is the statement's HEAD, ``lead`` says
# whether that head already ends in a WHERE, and ``tail`` / ``tailParams`` are what follows it. Nothing
# here scans the base SQL. A scan took a NESTED statement's tail keyword for the outer statement's
# (#198), counted a QUOTED ``?`` the placeholder render skips (#202), and derived a byte offset that is
# not the same number in five languages.


#: The six `at` labels the fail-closed field read names — one per leaf payload (``executeSQL`` /
#: ``pluck`` / ``group``), plus the control record, the dynamic-WHERE plan and one of its fragments.
_PAYLOAD = "the executeSQL payload"
_PLUCK = "the pluck payload"
_GROUP = "the group payload"
_RECORD = "the 'opts' control record"
_PLAN = "the 'whereDynamic' plan"
_FRAG = "a 'whereDynamic' fragment"

#: The DECLARED type of every leaf PORT and every field of every leaf struct, exactly as the catalog
#: spells it (``src/scp/leaf-transport.ts``) — the predicate :func:`_typed` confirms. ``int`` excludes
#: ``bool`` (a python bool IS an int) for the same reason bc's own value model does. ``string[]`` is the
#: ordered key-column TUPLE (``col`` / ``pk`` / ``fk``): every element must be a column NAME, the same
#: element check the go ``portStrings`` / rust ``port_strings`` probes make.
_PORT_TYPES: Dict[str, Callable[[Any], bool]] = {
    "bool": lambda v: isinstance(v, bool),
    "int": lambda v: isinstance(v, int) and not isinstance(v, bool),
    "string": lambda v: isinstance(v, str),
    "list": lambda v: isinstance(v, list),
    "string[]": lambda v: isinstance(v, list) and all(isinstance(e, str) for e in v),
    "record": lambda v: isinstance(v, Mapping),
}


def _typed(value: Any, what: str, declared: str) -> Any:
    """Confirm ONE unboxed value against its DECLARED type — the python leg's ONE wrong-type failure, and
    the twin of the go ``portErr`` wrong-variant half / rust ``port_mismatch``.

    A ``|null`` suffix marks a NULLABLE field, whose ``None`` is the declared absence. A field of the
    wrong type is the same ABI break as a missing one, for the same reason: the generator emits the
    literal the port's type says, so nothing else can arrive from a generated module. Coercing it instead
    ran an INSERT on the read seam (``returning`` not a bool), applied a predicate the call SKIPPED
    (``skipped`` not a bool), bound a value where none belongs (``params`` not a list), or FLIPPED a
    relation's cardinality — ``single`` coerced to a bool turned a ``hasMany`` into ONE nested child
    (#213)."""
    kind = declared[: -len("|null")] if declared.endswith("|null") else declared
    if kind != declared and value is None:
        return None
    if not _PORT_TYPES[kind](value):
        raise ValueError(f"scp leaf: {what} must be {declared}, got {type(value).__name__}")
    return value


def _required(record: Mapping[str, Any], name: str, at: str, declared: str) -> Any:
    """Read ONE DECLARED field out of a struct that IS present — the python leg's ONE fail-closed field
    read, for all THREE leaves (the twin of the go ``optRowField`` / rust ``take_opt_row`` discipline).
    Presence and the DECLARED type (:func:`_typed`) are confirmed at the SAME read, exactly as go's and
    rust's typed probes confirm both.

    ``None`` is a VALUE (the declared absence of a write mode / a plan / a cap / a model); a MISSING KEY
    is an ABI BREAK, and the two must not collapse: bc types a port by the literal wired into it and
    REJECTS a partial struct, so a generated module ALWAYS spells every field of every struct it wires.
    A key that is not there did not come from one, and defaulting it would silently downgrade a write to
    a read, drop a relation cap, erase a SKIP predicate (#205), or — on ``group`` — raise a bare
    ``KeyError`` that names no port at all (#213)."""
    if name not in record:
        raise ValueError(
            f"scp leaf: {at} is missing its '{name}' field — a generated module spells every "
            f"field of every struct it wires, so an ABSENT key is an ABI break (a null VALUE is how an "
            f"absent write mode / plan / cap is spelled)"
        )
    return _typed(record[name], f"{at}'s '{name}'", declared)


def _effective_statement(ports: Mapping[str, Any], plan: Any) -> Tuple[str, List[Any]]:
    """The ``(sql, params)`` a statement actually executes: the dynamic-WHERE plan assembled when one is
    present, the ports verbatim otherwise.

    ``plan`` is the control record's ``whereDynamic`` field (None ⇒ no dynamic WHERE — only a read that
    declares an OPTIONAL predicate carries one; CLAUDE.md §2). bc carries each fragment's SKIP decision
    as DATA: a skipped fragment is PRESENT with ``skipped`` true (never omitted), so assembly DROPS the
    ``skipped`` fragments. The survivors join with ``AND`` and the three pieces already in hand are
    CONCATENATED — the statement's HEAD (the ``sql`` port when a plan is present), the clause, the plan's
    ``tail`` — with the params in the same order: the head's, the survivors', the tail's."""
    params: List[Any] = _required(ports, "params", _PAYLOAD, "list")
    sql_port: str = _required(ports, "sql", _PAYLOAD, "string")
    if plan is None:
        return sql_port, params
    # EVERY field of EVERY fragment is unboxed fail-closed BEFORE any of them is used, skipped ones
    # included — a fragment is a PRESENT struct like every other and the generator spells it in full, so
    # a missing or mistyped field is an ABI break and NOT a default: without ``skipped`` the statement
    # applies a predicate the call SKIPPED, without ``sql`` the predicate is erased entirely, and without
    # ``params`` a value binds where none belongs — each silently returning DIFFERENT ROWS (#209). The
    # plan's own three fields are read the same way: a defaulted ``lead`` opens a second WHERE (or
    # continues an absent one) and a defaulted tail DROPS the ORDER BY and the page.
    unboxed = [
        (
            _required(f, "skipped", _FRAG, "bool"),
            _required(f, "sql", _FRAG, "string"),
            _required(f, "params", _FRAG, "list"),
        )
        for f in (_typed(frag, _FRAG, "record") for frag in _required(plan, "frags", _PLAN, "list"))
    ]
    lead: str = _required(plan, "lead", _PLAN, "string")
    tail: str = _required(plan, "tail", _PLAN, "string")
    tail_params: List[Any] = _required(plan, "tailParams", _PLAN, "list")
    return dynamic_where(sql_port, params, unboxed, lead, tail, tail_params)


# @implements FR-708
def dynamic_where(
    head: str,
    params: Sequence[Any],
    frags: Sequence[Tuple[bool, str, Sequence[Any]]],
    lead: str,
    tail: str,
    tail_params: Sequence[Any],
) -> Tuple[str, List[Any]]:
    """Assemble a statement with SKIP predicates: ``head``, the ``(skipped, sql, params)`` fragments that are
    not skipped — the first joined by ``lead``, the rest by ``AND`` — and ``tail``, with the params in that
    same order."""
    kept = [(frag_sql, frag_params) for skipped, frag_sql, frag_params in frags if not skipped]
    clause = "" if not kept else f" {lead} " + " AND ".join([frag_sql for frag_sql, _ in kept])
    return head + clause + tail, [*params, *[p for _, frag_params in kept for p in frag_params], *tail_params]


def _is_tuple_set(param: Sequence[Any], sql: str, index: int) -> bool:
    """A COMPOSITE relation key set: a bound array whose elements are the key TUPLES. Every other array
    param is a list of SCALAR cells, because no column class de-boxes to a nested list. An EMPTY set has
    no element to tell, so the rendered statement tells: a composite batch expands its param with
    ``json_array_elements``, which rejects PostgreSQL's own empty array text ``{}``."""
    if param:
        return isinstance(param[0], list)
    return f"json_array_elements(${index + 1}::json)" in sql


def _bind_params(params: Sequence[Any], dialect: str, sql: str) -> List[Any]:
    """Bind a leaf's resolved param list for the driver per dialect (the SAME rule as TS
    ``leaves.encodeParams``, mirrored by the rust / go leaf transports).

    A COMPOSITE key set binds as ONE JSON array-of-tuples string on EVERY dialect (#159) — PostgreSQL
    expands it server-side with ``json_array_elements``, and binding it natively would hand the server
    an ``int[][]`` no cast can turn into json. Any other array is a list of scalar cells: postgres binds
    it natively (``= ANY($1)``), sqlite/mysql JSON-encode it as ONE scalar string
    (``json_each`` / ``JSON_TABLE``). A scalar param binds unchanged."""
    return [
        p
        if not isinstance(p, list) or (dialect == "postgres" and not _is_tuple_set(p, sql, i))
        else json_array(p)
        for i, p in enumerate(params)
    ]


def json_array(values: Sequence[Any]) -> str:
    """A list param as the ONE JSON text a statement expands (``json_each`` / ``JSON_TABLE`` /
    ``json_array_elements``)."""
    return json.dumps(values, separators=(",", ":"), ensure_ascii=False)


def bind_statement(sql: str, params: Sequence[Any], dialect: str) -> Tuple[str, List[Any]]:
    """A final statement as the driver takes it: the dialect's placeholders, and each list param in the
    dialect's encoding."""
    if dialect == "postgres":
        # The DEFERRED `?::<T>[]` element type (#46) is resolved from the REAL bound key set —
        # the same render-layer step, and the same SSoT, the imperative relation path uses.
        for p in params:
            if isinstance(p, list):
                sql = resolve_pg_array_cast(sql, p)
    sql = render_placeholders(sql, dialect)
    return sql, _bind_params(params, dialect, sql)


def execute_sql(ports: Mapping[str, Any]) -> List[Any]:
    """The SQL transport (the ``executeSQL`` leaf): run ONE statement on the bound execution context and
    return its rows (a non-returning write: the one-row affected summary). Every SQL access funnels through
    the central execute/run seam — the SAME seam the runtime read/relation path uses (middleware-visible,
    N+1-free). A driver failure raises :class:`~litedbmodel_runtime.errors.SqlFailure`."""
    scope = bound_scope()
    active, dialect = scope.ctx, scope.dialect
    # The OPTIONAL ``opts`` control record — how to run the statement plus the two optional control
    # structs. An OMITTED port is the ONE legitimate absence: a plain READ with no dynamic WHERE and
    # no cap (the ONE statement shape that omits it, so its payload is ``sql`` + ``params`` and
    # nothing else). Once the port IS there it is read exactly like every field below — its own
    # ``None`` is the same plain read, anything that is not the control record is an ABI break.
    opts = _required(ports, "opts", _PAYLOAD, "record|null") if "opts" in ports else None
    # The NAMED connection (database) this statement runs on — the only control field that is a bare
    # nullable STRING rather than a struct. ``None`` ⇒ the DEFAULT connection; an ABSENT KEY is LOUD
    # like every other field of a record that IS present, because a name read as "no name" runs the
    # statement against a DIFFERENT database than its model declares (#217).
    db = None if opts is None else _required(opts, "db", _RECORD, "string|null")
    # The DYNAMIC (SKIP) WHERE is assembled FIRST: the final statement shape is only known here,
    # so the placeholder render must follow it (CLAUDE.md §2).
    # Every FIELD of a record that IS present is required — a missing or mistyped key is an ABI
    # break, not an absent value.
    plan = None if opts is None else _required(opts, "whereDynamic", _RECORD, "record|null")
    effective_sql, effective_params = _effective_statement(ports, plan)
    sql, params = bind_statement(effective_sql, effective_params, dialect)
    # ``write`` is the statement's RUN MODE: None ⇒ a read; a mapping ⇒ a write carrying its
    # OWN ``returning`` (ONE field, three values — "returns rows but is not a write" is not a
    # state the ABI can hold, #206).
    write = None if opts is None else _required(opts, "write", _RECORD, "record|null")
    returning = write is None or _required(write, "returning", "the 'write' mode", "bool")
    if write is not None and not scope.writable:
        check_write_allowed(scope.bound)
    # The seam INTENT the RUN MODE reduces to: a write mode PRESENT ⇒ a WRITE (the writer / tx
    # connection), absent ⇒ a READ. Derived BEFORE the branch, because the branch selects the
    # SEAM (``returning`` ⇒ the row seam) while the intent selects the CONNECTION
    # (:func:`~litedbmodel_runtime.connection_routing.resolve_pool`): a RETURNING write runs on
    # ``seam_execute`` and still belongs on the WRITER. Reading ``returning`` as the intent sent
    # ``INSERT … RETURNING`` to the READ REPLICA (#207).
    #
    # The NAMED database rides on the SAME intent, because ``resolve_pool`` resolves both
    # together: it picks the named connection's reader/writer PAIR first, then the write/sticky
    # split within it. ``None`` ⇒ the default connection, i.e. the intent every single-DB
    # statement has always carried.
    intent = StatementIntent(write is not None, db)
    if not returning:
        info = seam_run(active, sql, params, intent)
        # The affected-write summary row (uniform ``items`` output shape — TS ``writeSummary``).
        return [{"changes": info.changes, "lastInsertRowid": info.last_insert_rowid}]
    rows = seam_execute(active, sql, params, intent)
    # The RELATION runaway guard, on the RAW child rows — the only point they are visible (past
    # ``group`` the graph is already nested) and the reason the cap rides on this transport at all.
    # The comparison + error assembly are the shared :meth:`LimitExceededError.check` SSoT, so this
    # path cannot drift from the TS reference (the TS leaf throws the same class).
    guard = None if opts is None else _required(opts, "guard", _RECORD, "record|null")
    if guard is not None:
        at = "the 'guard' cap"
        LimitExceededError.check(
            _required(guard, "limit", at, "int"),
            len(rows),
            "relation",
            _required(guard, "model", at, "string|null"),
            _required(guard, "relation", at, "string"),
        )
    return rows

# ``pluck_keys`` / ``group_children`` read their ports through the SAME fail-closed reader the SQL transport uses
# (:func:`_required`) — a FLAT port shape is not a reason to trust it. A raw index turned a MISTYPED
# ``single`` into a silently flipped relation CARDINALITY (a ``hasMany`` nesting ONE child), a
# mistyped ``into`` into a relation nested under a stringified number, and an absent ``pk`` / ``col``
# into a bare ``KeyError`` that names no port at all (#213).


def pluck_keys(ports: Mapping[str, Any]) -> List[Any]:
    """The ``pluck`` leaf: rows + the ordered key-column tuple → the deduped, non-null batch key set."""
    col: Sequence[str] = _required(ports, "col", _PLUCK, "string[]")
    tuples = dedupe_key_tuples(_required(ports, "rows", _PLUCK, "list"), col)
    # single-key → a flat scalar key array (json_each scalar ``value``); composite → an
    # array-of-tuples (json_each per-ordinal ``$[i]``) — the shape the batched child SELECT binds.
    keys = [t[0] for t in tuples] if len(col) == 1 else [list(t) for t in tuples]
    return keys


def group_children(ports: Mapping[str, Any]) -> List[Any]:
    """The ``group`` leaf: parents + flat children → each parent with its children under ``into``."""
    into = _required(ports, "into", _GROUP, "string")
    single = _required(ports, "single", _GROUP, "bool")
    pk: Sequence[str] = _required(ports, "pk", _GROUP, "string[]")
    by_key = group_by_key(
        _required(ports, "children", _GROUP, "list"), _required(ports, "fk", _GROUP, "string[]")
    )
    # {...par, [into]: nested}: shallow-copy each parent (the input is not mutated — TS spread).
    out = [
        {**par, into: attach_to_parent(par, pk, by_key, single)}
        for par in _required(ports, "parents", _GROUP, "list")
    ]
    return out


# ── Render-layer placeholder resolution (spec §8) ──────────────────────────────
#
# The final render-layer steps that can only run once a statement's SQL text AND its bound params are
# final: resolve each deferred PG array-cast token from the array param that fills it, then rewrite
# ``?`` → the dialect placeholder form. ``execute_sql`` above is the SOLE caller — the dynamic (SKIP)
# WHERE is assembled first, so this placeholder render must follow it (CLAUDE.md §2).


def render_placeholders(sql: str, dialect_name: str) -> str:
    """Render each placeholder ``?`` → the dialect placeholder form: PG ``$N``, MySQL/SQLite keep ``?``.

    Byte-for-byte port of the TS ``renderPlaceholders``: PostgreSQL rewrites each ``?`` to ``$1,
    $2, …`` left-to-right, skipping any ``?`` that is text (``driver.placeholder_positions``). MySQL/SQLite
    leave the text unchanged.
    """
    if dialect_name != "postgres":
        return sql
    return to_dollar_placeholders(sql)


# The DEFERRED PG array-cast token: a placeholder in the STATIC SQL where the ``= ANY(?::<T>[])``
# element type is unknown at symbolic compile (a schema-less ``whereIn``). Resolved at render from
# the BOUND array via infer_pg_array_type — the same render-layer step as ``?``→``$N``.
PG_ARRAY_CAST_TOKEN = "@@PG_ARRAY_CAST@@"


def infer_pg_array_type(values: Sequence[Any], sql_cast: Any = None) -> str:
    """Port of the ORIGINAL ``inferPgArrayType`` (v1 ``LazyRelation``): sql_cast wins, else the
    element type is inferred from the sample values. ``bool`` is checked before ``int`` because
    ``bool`` is an ``int`` subclass in Python."""
    if sql_cast:
        return f"{sql_cast}[]"
    if len(values) == 0:
        return "text[]"
    sample = values[0]
    if isinstance(sample, bool):
        return "boolean[]"
    if isinstance(sample, int):
        return "bigint[]"
    if isinstance(sample, float):
        return "numeric[]"
    return "text[]"


def resolve_pg_array_cast(sql: str, values: Sequence[Any]) -> str:
    """Resolve the FIRST unresolved PG array-cast token to the element type inferred from
    ``values`` (mirrors TS ``resolvePgArrayCast``). SQL with no token is unchanged. An EMPTY list tells no
    type, and a guessed ``text[]`` does not compare with a non-text column, so ``= ANY(?)`` is left
    uncast: PostgreSQL then types the param from the column."""
    at = sql.find(PG_ARRAY_CAST_TOKEN)
    if at < 0:
        return sql
    head, after = sql[:at], sql[at + len(PG_ARRAY_CAST_TOKEN):]
    if not values and head.endswith("ANY(?::"):
        return head[:-2] + after
    return head + infer_pg_array_type(values) + after
