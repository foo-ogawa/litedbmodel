"""Frozen-corpus conformance test (WS7b #31; leaf/emitter cutover #144) — the §10 language axis.

The Python leg runs the module bc GENERATED for it from the SAME declaration the TS leg runs. These tests need no
server: the corpus is the supported version, it carries the three databases, and every vector names an endpoint the
generated modules actually expose. A drifted corpus, or a module regenerated from a different declaration, fails here.

The run of the vectors against the databases is that of `conformance/livedb-run.ts`, which starts
`python/conformance/livedb_runner.py`.
"""

from __future__ import annotations

import importlib.util
import inspect
import json
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent.parent
CORPUS = REPO / "conformance" / "vectors-livedb" / "livedb.json"
RUNNER = REPO / "python" / "conformance" / "livedb_runner.py"

LIVE_DIALECTS = ("sqlite", "postgres", "mysql")


def _load_runner():
    spec = importlib.util.spec_from_file_location("litedbmodel_livedb_runner", RUNNER)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


runner = _load_runner()
corpus = json.loads(CORPUS.read_text(encoding="utf-8"))


# @verifies GEN-15
def test_corpus_is_the_supported_version():
    assert corpus["corpusVersion"] == runner.SUPPORTED_CORPUS_VERSION


# @verifies GEN-15
def test_corpus_covers_both_live_dialects_with_the_same_cases():
    by_dialect = {d: {v["entry"] for v in corpus["vectors"] if v["dialect"] == d} for d in LIVE_DIALECTS}
    assert by_dialect["postgres"], "the corpus carries no postgres vectors"
    # The SAME declared endpoints on every database — that is what makes the §10 comparison meaningful.
    assert by_dialect["sqlite"] == by_dialect["postgres"] == by_dialect["mysql"]


# @verifies GEN-15
def test_corpus_carries_a_seeded_schema():
    assert len(corpus["schema"]) > 0


# @verifies GEN-15
@pytest.mark.parametrize("dialect", LIVE_DIALECTS)
def test_every_vector_names_an_endpoint_the_generated_module_exposes(dialect):
    """The generated module and the corpus come from ONE declaration, so every vector's `entry` must
    be a component of the module bc emitted, and the runner must resolve it to that component's
    generated entry function. This catches a stale generated module (or a stale corpus) with no
    database in the loop."""
    loaded = _load_runner()
    module = loaded._load_generated(dialect)
    names = set(module.COMPONENT_NAMES_NATIVE)
    for v in corpus["vectors"]:
        if v["dialect"] == dialect:
            assert v["entry"] in names, f"{v['name']}: '{v['entry']}' is not in the generated module"
            assert inspect.isfunction(loaded._entry(module, v["entry"])), (
                f"{v['name']}: the runner resolves no generated entry function for '{v['entry']}'"
            )
