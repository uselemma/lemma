from __future__ import annotations

import json
import math
import sys

import pytest

from uselemma_tracing.serialize import dumps_json


def _parse_like_ingest(text: str):
    """``JSON.parse`` semantics: the ``NaN`` / ``Infinity`` tokens are invalid."""

    def reject(token):
        raise ValueError(f"invalid JSON token {token}")

    return json.loads(text, parse_constant=reject)


class _Score(float):
    """A float subclass, as numpy's ``float64`` is."""


class _Unprintable:
    def __str__(self):
        raise RuntimeError("no str")


def test_plain_payload_encodes_as_json_dumps_does():
    value = {"a": [1, 2.5, "x", None, True], "b": {"c": "d"}, 3: "int key"}

    assert dumps_json(value) == json.dumps(value)


def test_non_finite_numbers_become_null_anywhere():
    value = {
        "score": float("nan"),
        "bounds": [float("inf"), float("-inf"), 0.5],
        "rows": [{"cell": _Score("nan")}, {"cell": _Score(2.0)}],
    }

    assert _parse_like_ingest(dumps_json(value)) == {
        "score": None,
        "bounds": [None, None, 0.5],
        "rows": [{"cell": None}, {"cell": 2.0}],
    }


def test_a_reference_cycle_degrades_only_the_repeated_value():
    doc: dict = {"id": 1}
    doc["self"] = doc
    items: list = ["a"]
    items.append(items)
    shared = {"k": "v"}

    decoded = _parse_like_ingest(
        dumps_json({"doc": doc, "items": items, "twice": [shared, shared]})
    )

    assert decoded == {
        "doc": {"id": 1, "self": "[unserializable: dict]"},
        "items": ["a", "[unserializable: list]"],
        "twice": [{"k": "v"}, {"k": "v"}],
    }


def test_an_object_that_cannot_be_encoded_degrades_to_a_placeholder():
    decoded = _parse_like_ingest(
        dumps_json({"ok": float("nan"), "bad": _Unprintable(), "kept": "yes"})
    )

    assert decoded == {
        "ok": None,
        "bad": "[unserializable: _Unprintable]",
        "kept": "yes",
    }


def test_keys_json_cannot_encode_are_stringified():
    value = {
        ("order", 1): "tuple",
        2: "int",
        None: "none",
        True: "bool",
        math.inf: "inf",
        "n": math.nan,
    }

    assert _parse_like_ingest(dumps_json(value)) == {
        "('order', 1)": "tuple",
        "2": "int",
        "null": "none",
        "true": "bool",
        "Infinity": "inf",
        "n": None,
    }


def test_sort_keys_handles_mixed_key_types():
    text = dumps_json(
        {"b": 1, 2: float("nan"), ("t",): 3}, separators=(",", ":"), sort_keys=True
    )

    assert text == '{"(\'t\',)":3,"2":null,"b":1}'


def test_a_container_that_fails_to_iterate_degrades_to_a_placeholder():
    class BrokenDict(dict):
        def items(self):
            raise RuntimeError("closed")

    class BrokenList(list):
        def __iter__(self):
            raise RuntimeError("closed")

    decoded = _parse_like_ingest(
        dumps_json(
            {"a": BrokenDict(x=1), "b": BrokenList([1]), "n": math.nan, "kept": 1}
        )
    )

    assert decoded == {
        "a": "[unserializable: BrokenDict]",
        "b": "[unserializable: BrokenList]",
        "n": None,
        "kept": 1,
    }


def test_nesting_past_the_recursion_limit_degrades_only_the_deep_part():
    deep: list = [math.nan]
    for _ in range(sys.getrecursionlimit() * 2):
        deep = [deep]

    decoded = _parse_like_ingest(dumps_json({"deep": deep, "kept": "yes"}))

    assert decoded["kept"] == "yes"
    assert "[unserializable: list]" in json.dumps(decoded["deep"])


@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
def test_a_bare_non_finite_number_is_null(value):
    assert dumps_json(value) == "null"
