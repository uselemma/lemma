from __future__ import annotations

import dataclasses
import datetime
import enum
import json
import math
import sys
import threading

import pydantic
import pydantic.dataclasses
import pytest
from langchain_core.documents import Document
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage
from pydantic import v1 as pydantic_v1

from helpers import parse_like_ingest
from uselemma_tracing.serialize import TRACE_STRING_MAX_LENGTH, _encode_object, dumps_json


class _Score(float):
    """A float subclass, as numpy's ``float64`` is."""


class _Unprintable:
    def __str__(self):
        raise RuntimeError("no str")


class _Opaque:
    def __str__(self):
        return "opaque"


class _Status(enum.Enum):
    SHIPPED = "shipped"


@pytest.mark.parametrize(
    "options", [{}, {"separators": (",", ":"), "sort_keys": True}]
)
def test_encodes_as_json_dumps_does_below_the_cap(options):
    small = {"a": [1, 2.5, "x", None, True], "b": {"c": "d"}}
    # Over the string cap in total, with no single string over it.
    large = {
        "rows": [
            {
                "id": n,
                "text": "row " * 50,
                "score": n / 3,
                "at": datetime.date(2026, 1, 2),
                "status": _Status.SHIPPED,
                "tags": ("a", None),
            }
            for n in range(500)
        ]
    }

    for value in (small, large):
        assert dumps_json(value, **options) == json.dumps(
            value, default=_encode_object, allow_nan=False, **options
        )


def test_an_int_key_encodes_as_json_dumps_does():
    assert dumps_json({3: "int key"}) == json.dumps({3: "int key"})


def test_non_finite_numbers_become_null_anywhere():
    value = {
        "score": float("nan"),
        "bounds": [float("inf"), float("-inf"), 0.5],
        "rows": [{"cell": _Score("nan")}, {"cell": _Score(2.0)}],
    }

    assert parse_like_ingest(dumps_json(value)) == {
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

    decoded = parse_like_ingest(
        dumps_json({"doc": doc, "items": items, "twice": [shared, shared]})
    )

    assert decoded == {
        "doc": {"id": 1, "self": "[unserializable: dict]"},
        "items": ["a", "[unserializable: list]"],
        "twice": [{"k": "v"}, {"k": "v"}],
    }


def test_an_object_that_cannot_be_encoded_degrades_to_a_placeholder():
    decoded = parse_like_ingest(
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

    assert parse_like_ingest(dumps_json(value)) == {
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

    decoded = parse_like_ingest(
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

    decoded = parse_like_ingest(dumps_json({"deep": deep, "kept": "yes"}))

    assert decoded["kept"] == "yes"
    assert "[unserializable: list]" in json.dumps(decoded["deep"])


@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
def test_a_bare_non_finite_number_is_null(value):
    assert dumps_json(value) == "null"


# Rich objects are sent as their fields, the way JSON.stringify sends an object.


def test_pydantic_v2_model_is_sent_as_its_json_dump():
    class Answer(pydantic.BaseModel):
        ship_date: datetime.date
        confidence: float
        status: _Status

    value = Answer(
        ship_date=datetime.date(2026, 12, 4),
        confidence=float("nan"),
        status=_Status.SHIPPED,
    )

    assert parse_like_ingest(dumps_json(value)) == {
        "ship_date": "2026-12-04",
        "confidence": None,
        "status": "shipped",
    }


def test_pydantic_v2_json_only_serializer_applies():
    class Credentials(pydantic.BaseModel):
        user: str
        api_key: str

        @pydantic.field_serializer("api_key", when_used="json")
        def _mask(self, _value: str) -> str:
            return "***"

    value = Credentials(user="svc", api_key="sk-live")

    assert json.loads(dumps_json(value)) == {"user": "svc", "api_key": "***"}


def test_pydantic_dataclass_is_sent_through_pydantic_serializer():
    @pydantic.dataclasses.dataclass
    class Account:
        user: str
        password: str = pydantic.Field(default="hunter2", exclude=True)
        api_key: str = "sk-live"

        @pydantic.field_serializer("api_key", when_used="json")
        def _mask(self, _value: str) -> str:
            return "***"

    assert json.loads(dumps_json(Account(user="svc"))) == {"user": "svc", "api_key": "***"}


def test_pydantic_v2_field_pydantic_cannot_dump_keeps_the_rest_of_the_model():
    class State(pydantic.BaseModel):
        model_config = pydantic.ConfigDict(arbitrary_types_allowed=True)

        question: str
        password: str = pydantic.Field(default="hunter2", exclude=True)
        api_key: str = "sk-live"
        client: object = None

        @pydantic.field_serializer("api_key", when_used="json")
        def _mask(self, _value: str) -> str:
            return "***"

    value = State(question="q", client=_Opaque())

    assert json.loads(dumps_json(value)) == {
        "question": "q",
        "api_key": "***",
        "client": "opaque",
    }


def test_pydantic_v2_binary_field_is_sent_as_its_size_and_honors_exclude():
    class Upload(pydantic.BaseModel):
        name: str
        data: bytes
        token: str = pydantic.Field(default="t0k", exclude=True)

    value = Upload(name="cat.png", data=b"\x89PNG")

    assert json.loads(dumps_json(value)) == {
        "name": "cat.png",
        "data": "[binary 4 bytes]",
    }


def test_pydantic_v2_field_names_match_model_dump_not_aliases():
    class Order(pydantic.BaseModel):
        user_id: int = pydantic.Field(alias="userId")

    @pydantic.dataclasses.dataclass
    class Line:
        sku_code: str = pydantic.Field(alias="skuCode")

    value = {"order": Order(userId=1), "line": Line(skuCode="a")}

    assert json.loads(dumps_json(value)) == {
        "order": {"user_id": 1},
        "line": {"sku_code": "a"},
    }


@pytest.mark.skipif(
    "serialize_by_alias" not in pydantic.ConfigDict.__annotations__,
    reason="serialize_by_alias is pydantic 2.11+",
)
def test_pydantic_v2_nested_model_keeps_its_own_alias_setting():
    class Inner(pydantic.BaseModel):
        model_config = pydantic.ConfigDict(serialize_by_alias=True)

        inner_id: int = pydantic.Field(alias="innerId")

    class Outer(pydantic.BaseModel):
        outer_id: int = pydantic.Field(alias="outerId")
        inner: Inner

    value = Outer(outerId=1, inner=Inner(innerId=2))

    assert json.loads(dumps_json(value)) == value.model_dump(mode="json")


def test_pydantic_v2_python_mode_retry_skips_json_only_serializers():
    # The documented limit: a JSON-mode failure falls back to Python mode.
    class Upload(pydantic.BaseModel):
        data: bytes
        api_key: str = "sk-live"

        @pydantic.field_serializer("api_key", when_used="json")
        def _mask(self, _value: str) -> str:
            return "***"

    assert json.loads(dumps_json(Upload(data=b"ok"))) == {"data": "ok", "api_key": "***"}
    assert json.loads(dumps_json(Upload(data=b"\x89PNG"))) == {
        "data": "[binary 4 bytes]",
        "api_key": "sk-live",
    }


def test_only_pydantic_instances_are_dumped_as_models():
    class Answer(pydantic.BaseModel):
        text: str

    class LooksLikeAModel:
        def model_dump(self):
            return {"leaked": True}

        def __str__(self):
            return "looks-like-a-model"

    decoded = json.loads(dumps_json({"schema": Answer, "duck": LooksLikeAModel()}))

    assert decoded == {"schema": str(Answer), "duck": "looks-like-a-model"}


def test_pydantic_v1_model_is_sent_as_its_fields():
    class Order(pydantic_v1.BaseModel):
        id: int
        placed_at: datetime.datetime

    value = Order(id=1843, placed_at=datetime.datetime(2026, 12, 1, 9, 30))

    assert json.loads(dumps_json(value)) == {
        "id": 1843,
        "placed_at": "2026-12-01T09:30:00",
    }


def test_dataclass_is_sent_as_its_fields_without_copying_them():
    @dataclasses.dataclass
    class Line:
        sku: str
        tags: set

    @dataclasses.dataclass
    class Order:
        id: int
        lines: list
        lock: object

    value = Order(id=1, lines=[Line(sku="a", tags={"x"})], lock=threading.Lock())

    decoded = json.loads(dumps_json(value))

    assert decoded["id"] == 1
    assert decoded["lines"] == [{"sku": "a", "tags": ["x"]}]
    assert decoded["lock"].startswith("<unlocked _thread.lock")


def test_datetimes_enums_sets_and_bytes_are_sent_as_json_values():
    value = {
        "at": datetime.datetime(2026, 1, 2, 3, 4, 5, tzinfo=datetime.timezone.utc),
        "on": datetime.date(2026, 1, 2),
        "time": datetime.time(3, 4, 5),
        "status": _Status.SHIPPED,
        "ids": frozenset({7}),
        "text": b"plain text",
        "image": b"\x89PNG",
        "buffer": bytearray(b"\xff\xfe"),
        "view": memoryview(b"view"),
    }

    assert json.loads(dumps_json(value)) == {
        "at": "2026-01-02T03:04:05+00:00",
        "on": "2026-01-02",
        "time": "03:04:05",
        "status": "shipped",
        "ids": [7],
        "text": "[binary 10 bytes]",
        "image": "[binary 4 bytes]",
        "buffer": "[binary 2 bytes]",
        "view": "[binary 4 bytes]",
    }


def test_langchain_messages_are_sent_with_role_and_tool_call_fields():
    messages = [
        SystemMessage(content="Be brief."),
        HumanMessage(content="When does order 1843 ship?", id="msg-1"),
        AIMessage(
            content="",
            tool_calls=[{"name": "lookup_order", "args": {"id": 1843}, "id": "call-1"}],
        ),
        ToolMessage(content='{"eta": "Friday"}', tool_call_id="call-1", name="lookup_order"),
    ]

    assert json.loads(dumps_json({"messages": messages})) == {
        "messages": [
            {"role": "system", "content": "Be brief."},
            {"role": "user", "content": "When does order 1843 ship?"},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "name": "lookup_order",
                        "arguments": '{"id":1843}',
                        "id": "call-1",
                    }
                ],
            },
            {
                "role": "tool",
                "content": '{"eta": "Friday"}',
                "tool_call_id": "call-1",
                "name": "lookup_order",
                "is_error": False,
            },
        ]
    }


def test_langchain_document_is_sent_as_content_and_metadata():
    value = Document(page_content="Orders ship in 3 days.", metadata={"src": "faq.md"})

    assert json.loads(dumps_json([value])) == [
        {"page_content": "Orders ship in 3 days.", "metadata": {"src": "faq.md"}}
    ]


# Long strings are cut at TRACE_STRING_MAX_LENGTH.


def test_strings_at_and_under_the_cap_are_sent_whole():
    at_cap = "a" * TRACE_STRING_MAX_LENGTH
    under = "b" * (TRACE_STRING_MAX_LENGTH - 1)

    assert json.loads(dumps_json({"at": at_cap, "under": under})) == {
        "at": at_cap,
        "under": under,
    }


def test_a_string_over_the_cap_is_cut_and_says_how_much():
    over = "a" * TRACE_STRING_MAX_LENGTH + "bc"

    decoded = json.loads(dumps_json({"doc": over, "kept": "short"}))

    assert decoded == {
        "doc": "a" * TRACE_STRING_MAX_LENGTH + "…[truncated 2 chars]",
        "kept": "short",
    }


def test_the_cap_counts_characters_not_encoded_length():
    # Each "\u00e9" is one character, two UTF-8 bytes and six escaped characters.
    accented = "\u00e9" * TRACE_STRING_MAX_LENGTH

    assert json.loads(dumps_json([accented])) == [accented]


def test_the_cap_counts_code_points_outside_the_basic_plane():
    # One code point here; the TypeScript SDK counts it as two UTF-16 units.
    value = "x" * (TRACE_STRING_MAX_LENGTH - 1) + "\U0001f600tail"

    assert json.loads(dumps_json(value)) == (
        "x" * (TRACE_STRING_MAX_LENGTH - 1) + "\U0001f600…[truncated 4 chars]"
    )


def test_the_cap_applies_at_any_depth_and_to_encoded_objects():
    class Huge:
        def __str__(self):
            return "x" * (TRACE_STRING_MAX_LENGTH + 10)

    cut = "x" * TRACE_STRING_MAX_LENGTH + "…[truncated 10 chars]"

    decoded = json.loads(
        dumps_json({"rows": [{"text": "x" * (TRACE_STRING_MAX_LENGTH + 10)}], "obj": Huge()})
    )

    assert decoded == {"rows": [{"text": cut}], "obj": cut}


def test_an_attribute_sent_as_encoded_json_is_cut_as_text():
    tools = [{"name": f"tool_{n}", "description": "d" * 200} for n in range(400)]
    encoded = dumps_json(tools, separators=(",", ":"))

    sent = json.loads(dumps_json({"llm.tools": encoded}))["llm.tools"]

    assert len(encoded) > TRACE_STRING_MAX_LENGTH
    assert sent == (
        encoded[:TRACE_STRING_MAX_LENGTH]
        + f"…[truncated {len(encoded) - TRACE_STRING_MAX_LENGTH} chars]"
    )
