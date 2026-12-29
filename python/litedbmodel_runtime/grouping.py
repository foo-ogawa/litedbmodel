"""The grouping of a relation: the keys its children are read by, and the children of each parent (TS
``src/scp/grouping.ts``). Nothing here touches SQL or a driver."""

from __future__ import annotations

import re
from collections import defaultdict
from operator import attrgetter
from typing import Any, Dict, List, Optional, Sequence, Tuple

# @implements REL-1
__all__ = ["distinct_keys", "fraction_key", "group_by_key", "identity", "keys_to_match", "with_equal_keys"]


# @implements REL-1
def _identities(keys: Sequence[Any]) -> Sequence[Any]:
    """The identity of each key: the key, or of a composite one, a pair (``a``, ``b``, whose ``b`` may be another), the
    tuple of its values. The keys of a relation, a parent's and a child's, are of one declared type."""
    first = next((key for key in keys if key is not None), None)
    if not hasattr(first, "a"):
        return keys
    of = _PAIR if not hasattr(first.b, "a") else lambda key: (key.a, *_identities([key.b]))
    return [key and of(key) for key in keys]


_PAIR = attrgetter("a", "b")


# @implements REL-1
def distinct_keys(keys: Sequence[Any]) -> List[Any]:
    """The keys, each once, without ``None``, in the order they appear."""
    found: Dict[Any, Any] = {}
    for ident, key in zip(_identities(keys), keys):
        if ident not in found:
            found[ident] = key
    found.pop(None, None)
    return list(found.values())


# @implements REL-1
def group_by_key(children: Sequence[Any], keys: Sequence[Any]) -> Dict[Any, List[Any]]:
    """The children of each key, by its :func:`identity`. ``keys`` are the key of each child."""
    by_key: Dict[Any, List[Any]] = defaultdict(list)
    for ident, child in zip(_identities(keys), children):
        by_key[ident].append(child)
    by_key.pop(None, None)
    return by_key


# @implements REL-1
def identity(key: Any) -> Any:
    """The identity of one key, ``None`` where any of its values is."""
    [ident] = _identities([key])
    return None if type(ident) is tuple and None in ident else ident


_FRACTION = re.compile(r"\.(\d*?)0+(?!\d)")


# @implements REL-1
def fraction_key(text: Optional[str]) -> Optional[str]:
    """The ``fractionKey`` leaf: the text of a DECIMAL or a time in a key, as the database compares it: without the zeros its
    column writes at the end of the fraction. A column of a row may be ``None``."""
    return text if text is None else _FRACTION.sub(lambda m: f".{m[1]}" if m[1] else "", text, count=1)


# @implements REL-1
def keys_to_match(keys: Sequence[Any], child_keys: Sequence[Any], always: bool) -> List[Any]:
    """The ``keysToMatch`` leaf: the ``keys`` to ask the database about, which of its keys are equal to them: all, when a child has
    a key that is written as none of them is; else, with ``always``, those without a child; else none."""
    ids = _identities(keys)
    children = {ident for ident in _identities(child_keys) if ident is not None}
    if not children.issubset(ids):
        return list(keys)
    return [key for key, ident in zip(keys, ids) if ident not in children] if always and children else []


# @implements REL-1
def with_equal_keys(children: Sequence[Any], child_keys: Sequence[Any], asked: Sequence[Any], equal: Sequence[Any]) -> Tuple[List[Any], List[Any]]:
    """The ``children`` in their order and the key of each, and each once more with every other key of ``asked`` the database
    takes for equal to its own: ``equal`` has the number of the key in ``asked``, from 1, and the key of a child."""
    others: Dict[Any, Dict[int, Any]] = defaultdict(dict)
    for pair in equal:
        ident, key = identity(pair.b), asked[pair.a - 1]
        if identity(key) != ident:
            others[ident][pair.a] = key
    found: List[Any] = []
    keys: List[Any] = []
    for child, key, ident in zip(children, child_keys, _identities(child_keys)):
        of = [key, *others[ident].values()] if ident in others else [key]
        found.extend([child] * len(of))
        keys.extend(of)
    return found, keys
