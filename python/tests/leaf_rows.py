"""The rows of a statement as lists of dicts, and a relation of them — for a test that calls the leaves itself."""

from litedbmodel_runtime.grouping import group_by_key, identity
from litedbmodel_runtime.leaves import distinct


def dicts(rows):
    return [dict(row) for row in rows]


def keys_of(rows, column):
    """The keys of a relation, as the generated code reads them of its rows."""
    return distinct([row.get(column) for row in rows])


def nested(parents, children, pk, fk, into, single=False):
    """Each parent, a dict, with its children in ``into``."""
    by_key = group_by_key(dicts(children), [row.get(fk) for row in children])
    own = [by_key.get(identity(row.get(pk)), []) for row in parents]
    return [{**row, into: next(iter(of), None) if single else of} for row, of in zip(parents, own)]
