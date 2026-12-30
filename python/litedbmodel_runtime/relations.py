"""The relations of rows that were read: read when they are used, for all the rows read together (:func:`related`)."""

from __future__ import annotations

import threading
from dataclasses import dataclass
from typing import AbstractSet, Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple, Union

from .grouping import distinct_keys, group_by_key, identity, keys_to_match, with_equal_keys

# @implements REL-8
__all__ = ["RowGroup"]

#: A key column of a relation, and with it the form its texts are compared in, when they have one.
_Column = Union[str, Tuple[str, Callable[[Any], Any]]]

#: What asks the database for the keys equal to those without a child, and whether it is asked for one without a child alone.
_Equal = Tuple[Callable[[List[Any]], List[Any]], bool]


# @implements REL-8
class RowGroup:
    """The base of the generated row of a model with relations. ``_group`` is what the row shares with those it was read
    with; it is no field, so a comparison, ``repr`` and ``asdict`` leave it out. A row the application made has none."""

    __slots__ = ("_group",)

    # @implements REL-7
    def clear_relations(self) -> None:
        """Have the relations of the row, and of those it was read with, read again when they are next used."""
        group = getattr(self, "_group", None)
        if group is not None:
            group.relations = {}


# @implements REL-8
class Group:
    """What the rows read together share: the values they were read as, and their relations. The keys of a relation are
    taken from the values when it is first used: what the application does to the rows is not seen here, and the group,
    which does not have the rows, keeps none of them alive."""

    __slots__ = ("values", "at", "key_columns", "relations", "lock")

    def __init__(self, values: Optional[Sequence[Sequence[Any]]] = None, at: Optional[Mapping[str, int]] = None, key_columns: Sequence[str] = ()) -> None:
        #: The values of each row read, and where each column is in them; ``None``: a row read alone, or made.
        self.values = values
        self.at = at
        #: The columns the relations are read by.
        self.key_columns = key_columns
        self.relations: Dict[Any, _Relation] = {}
        self.lock = threading.Lock()

    def __reduce__(self) -> Any:
        """``pickle`` has the values of the key columns alone, so that a row does not take the others' values with it. The
        relations are read again when they are used."""
        if self.values is None:
            return Group, ()
        keys = self.key_columns
        return Group, ([[row[self.at[k]] for k in keys] for row in self.values], {k: i for i, k in enumerate(keys)}, keys)

    def __deepcopy__(self, memo: Any) -> "Group":
        """The values are only read, so a copy shares them; it reads the relations again when they are used."""
        return Group(self.values, self.at, self.key_columns)

    def keys(self, like: Any, columns: Sequence[_Column]) -> Sequence[Any]:
        """The keys the rows read together have in ``columns``; of several, pairs as ``like`` is one."""
        return _keys(like, [self._cells(column) for column in columns])

    def _cells(self, column: _Column) -> List[Any]:
        if isinstance(column, str):
            at = self.at[column]
            return [row[at] for row in self.values]
        name, form = column
        return [form(cell) for cell in self._cells(name)]

    def relation(self, name: Any) -> "_Relation":
        found = self.relations.get(name)
        if found is None:
            with self.lock:
                found = self.relations.setdefault(name, _Relation())
        return found


# @implements REL-8, REL-6
class _Relation:
    """One relation of the rows read together."""

    __slots__ = ("children", "all", "known", "given", "reads")

    def __init__(self) -> None:
        #: The children of each key that has any, or, read for one key, ``all`` of them with none here.
        self.children: Optional[Dict[Any, List[Any]]] = None
        self.all: List[Any] = []
        #: The keys they were read for; ``None``: those of the rows read together, not asked for yet.
        self.known: Optional[AbstractSet[Any]] = None
        #: The keys a method read them for; the set of them is made when a key with no children is asked for.
        self.given: Optional[Sequence[Any]] = None
        self.reads: List[_Read] = []

    def put(self, children: List[Any], child_keys: Optional[Sequence[Any]]) -> None:
        """Have ``children``, with the key of each, or without one when they are all of one key."""
        self.all = children if child_keys is None else []
        self.children = {} if child_keys is None else group_by_key(children, child_keys)


class _Read:
    """A read of a relation that has not ended: the transaction it is in, and its failure."""

    __slots__ = ("tx", "ended", "failure")

    def __init__(self, tx: Any) -> None:
        self.tx = tx
        self.ended = threading.Event()
        self.failure: Optional[Exception] = None


# @implements REL-8, REL-6, REL-5
def related(row: RowGroup, name: str, columns: Sequence[_Column], key: Any, read: Callable[[List[Any]], List[Any]], child_key: Callable[[Any], Any], transaction: Callable[[], Any], equal: Optional[_Equal] = None) -> List[Any]:
    """The children the row of ``key`` has in the relation ``name``, whose keys are in ``columns``. They are read when a row
    first uses the relation, by ``read``, for all the rows it was read with; ``child_key`` is the key a child is of. Those
    that ask while they are being read wait for them, and have their failure; the next one reads again. A ``None`` key has
    none, and sends nothing. A row whose key was changed since it was read reads for itself. ``equal`` is of a key with a
    text (:func:`~litedbmodel_runtime.grouping.keys_to_match`)."""
    ident = identity(key)
    if ident is None:
        return []
    group = _group_of(row)
    alone = group.values is None
    relation = group.relation(name)
    if relation.children is None:
        _read(group, relation, lambda: [key] if alone else distinct_keys(group.keys(key, columns)), read, child_key, transaction(), equal)
    children = relation.children.get(ident)
    if children is not None:
        return children
    if relation.known is None:
        keys = relation.given
        if keys is None:
            keys = [key] if alone else group.keys(key, columns)
        relation.known = {identity(k) for k in keys}
    if ident in relation.known:
        return relation.all
    relation = group.relation((name, ident))
    if relation.children is None:
        _read(group, relation, lambda: [key], read, child_key, transaction())
    return relation.all


_creating = threading.Lock()


def _group_of(row: Any) -> Group:
    """The group of ``row``; a row read alone, or made, gets one when a relation of it is first used."""
    group = getattr(row, "_group", None)
    if group is None:
        with _creating:
            group = getattr(row, "_group", None)
            if group is None:
                group = row._group = Group()
    return group


def _read(group: Group, relation: _Relation, keys_of: Callable[[], List[Any]], read: Callable[[List[Any]], List[Any]], child_key: Callable[[Any], Any], tx: Any, equal: Optional[_Equal] = None) -> None:
    while True:
        with group.lock:
            if relation.children is not None:
                return
            # A read outside this transaction may be waiting for the connection the transaction holds.
            other = next((r for r in relation.reads if tx is None or r.tx is tx), None)
            if other is None:
                mine = _Read(tx)
                relation.reads.append(mine)
                break
        other.ended.wait()
        if other.failure is not None:
            raise other.failure
        # The other ended with neither, by an interrupt of its own: this one reads.
    try:
        keys = keys_of()
        children = read(keys)
        if len(keys) == 1:
            relation.known = {identity(keys[0])}
            relation.put(children, None)
        else:
            relation.put(*_by_the_database(keys, children, [child_key(c) for c in children], equal))
    except Exception as failure:
        mine.failure = failure
        raise
    finally:
        with group.lock:
            relation.reads.remove(mine)
        mine.ended.set()


def _by_the_database(keys: List[Any], children: List[Any], child_keys: List[Any], equal: Optional[_Equal]) -> Tuple[List[Any], List[Any]]:
    """The ``children`` and the key of each, and those the database takes for equal to a key without a child."""
    asked = keys_to_match(keys, child_keys, equal[1]) if equal is not None else []
    if not asked:
        return children, child_keys
    return with_equal_keys(children, child_keys, asked, equal[0](asked))


def _keys(like: Any, columns: Sequence[Sequence[Any]]) -> Sequence[Any]:
    """The keys the rows have in ``columns``: of several, pairs as ``like`` is one."""
    if len(columns) == 1:
        return columns[0]
    rest = _keys(like.b, columns[1:])
    return [None if a is None or b is None else type(like)(a=a, b=b) for a, b in zip(columns[0], rest)]


# @implements REL-8
def loaded(row: RowGroup, name: str, children: List[Any], child_keys: Optional[Sequence[Any]], keys: Sequence[Any]) -> None:
    """Give the rows of a group the children a method read for them, for ``keys``, as :func:`related` would. ``child_keys``
    is ``None`` when they are all of one row."""
    relation = _Relation()
    relation.put(children, child_keys)
    relation.given = keys
    _group_of(row).relations[name] = relation


# @implements REL-8
def held(row: RowGroup, name: str, key: Any) -> List[Any]:
    """The children a method has read for the row of ``key`` (:func:`loaded`)."""
    ident = identity(key)
    relation = row._group.relations[name]
    return [] if ident is None else relation.children.get(ident, relation.all)


# @implements REL-1
@dataclass(slots=True)
class _Pair:
    """A key of two values."""

    a: Any
    b: Any


# @implements REL-1
def pair_of(a: Any, b: Any) -> Optional[_Pair]:
    """The key of two values, ``None`` when one of them is."""
    return None if a is None or b is None else _Pair(a, b)


# @implements REL-8
def joined(rows: List[Any], values: Sequence[Sequence[Any]], at: Mapping[str, int]) -> List[Any]:
    """``rows``, those of one read, with what they share."""
    group = Group(values, at, type(rows[0])._relation_keys)
    for row in rows:
        row._group = group
    return rows
