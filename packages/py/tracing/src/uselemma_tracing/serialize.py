"""Encode trace content as JSON that ingest accepts.

Ingest parses the body with ``JSON.parse``, so a non-finite float is sent as
``null``, as ``JSON.stringify`` does. A pydantic model, a dataclass or a
LangChain document is sent as its fields, the way ``JSON.stringify`` sends a
JavaScript object, and a LangChain message as ``{role, content, ...}``.
Datetimes, enums, sets and bytes have JSON forms of their own, and any other
object is sent as its ``str()``. A value that can't be encoded, such as a
reference cycle or an object whose ``str()`` raises, becomes a placeholder in
its own field, so one bad value never drops the trace. A string longer than
``MAX_STRING_FIELD_CHARS`` keeps that many characters and ends with
``…[truncated N chars]``, so one huge field can't push a trace past ingest's
size limit.
"""

from __future__ import annotations

import dataclasses
import datetime
import enum
import json
import math
import sys
from typing import Any

# Longest string sent in one field, in characters: 64 KB of ASCII text.
MAX_STRING_FIELD_CHARS = 65_536


def dumps_json(
    value: Any,
    *,
    separators: tuple[str, str] | None = None,
    sort_keys: bool = False,
) -> str:
    try:
        text = json.dumps(
            value,
            default=_encode_object,
            allow_nan=False,
            separators=separators,
            sort_keys=sort_keys,
        )
    except Exception:
        pass
    else:
        # A string encodes to at least its own length, so text within the cap
        # holds no string to cut. Only a longer payload, or one the C encoder
        # rejects, pays for the Python walk below.
        if len(text) <= MAX_STRING_FIELD_CHARS:
            return text
    return json.dumps(
        _json_safe(value, set()),
        allow_nan=False,
        separators=separators,
        sort_keys=sort_keys,
    )


def _encode_object(value: Any) -> Any:
    """What a value that isn't a JSON type is sent as."""
    # LangChain messages and documents are pydantic models, so they are
    # matched before the pydantic branches.
    if _is_instance(value, "langchain_core.messages.base", "BaseMessage"):
        # Imported here: ``langchain`` imports ``client``, which imports this
        # module.
        from .langchain import normalize_message

        return normalize_message(value)
    if _is_instance(value, "langchain_core.documents.base", "Document"):
        return _langchain_document(value)
    # A pydantic v2 model or pydantic dataclass, through the serializer behind
    # ``model_dump``.
    pydantic_serializer = getattr(type(value), "__pydantic_serializer__", None)
    if pydantic_serializer is not None:
        return _pydantic_json(value, pydantic_serializer)
    # A pydantic<2 install (pydantic.main) or the pydantic.v1 shim.
    if _is_instance(value, "pydantic.main", "BaseModel") or _is_instance(
        value, "pydantic.v1.main", "BaseModel"
    ):
        return value.dict()
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        # Shallow, unlike ``asdict``, which deep-copies every field value.
        return {f.name: getattr(value, f.name) for f in dataclasses.fields(value)}
    if isinstance(value, (datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, enum.Enum):
        return value.value
    if isinstance(value, (set, frozenset)):
        return list(value)
    if isinstance(value, (bytes, bytearray, memoryview)):
        return _bytes(value)
    return str(value)


def _is_instance(value: Any, module: str, class_name: str) -> bool:
    # Looked up in ``sys.modules``: an instance exists only once its module is
    # imported, so this never imports an optional framework.
    cls = getattr(sys.modules.get(module), class_name, None)
    return cls is not None and isinstance(value, cls)


def _langchain_document(document: Any) -> dict[str, Any]:
    encoded = {"page_content": document.page_content, "metadata": document.metadata}
    if getattr(document, "id", None):
        encoded["id"] = document.id
    return encoded


def _pydantic_json(value: Any, serializer: Any) -> Any:
    options = _pydantic_alias_options()
    try:
        # ``fallback`` sends a field value of a type pydantic doesn't know
        # through these rules, keeping the rest of the dump.
        return serializer.to_python(
            value, mode="json", warnings=False, fallback=_encode_object, **options
        )
    except Exception:
        # Pydantic can't write the whole model as JSON: for example, it holds
        # bytes that aren't UTF-8 or a value whose ``str()`` raises. Python
        # mode keeps the structure and applies ``exclude`` and ``SecretStr``,
        # but not ``when_used="json"`` serializers.
        return serializer.to_python(value, warnings=False, **options)


def _pydantic_alias_options() -> dict[str, Any]:
    config_keys = getattr(
        getattr(sys.modules.get("pydantic"), "ConfigDict", None), "__annotations__", {}
    )
    if "serialize_by_alias" in config_keys:
        # Pydantic 2.11+: the core resolves each model's own setting, as
        # ``model_dump`` does.
        return {}
    # Before 2.11 the core defaulted to aliases; ``model_dump`` passes False.
    return {"by_alias": False}


def _bytes(value: bytes | bytearray | memoryview) -> str:
    data = bytes(value)
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        # Raw binary bloats the payload and isn't readable, so only its size
        # is sent.
        return f"[binary {len(data)} bytes]"


def _placeholder(value: Any) -> str:
    return f"[unserializable: {type(value).__name__}]"


def _json_safe(value: Any, ancestors: set[int]) -> Any:
    """``value`` as JSON types, with long strings cut and only the parts
    ``json.dumps`` rejects degraded."""
    if isinstance(value, str):
        return _cap_string(value)
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if value is None or isinstance(value, int):
        return value
    if id(value) in ancestors:
        return _placeholder(value)
    ancestors.add(id(value))
    try:
        if isinstance(value, dict):
            return {
                _json_key(key): _json_safe(item, ancestors)
                for key, item in value.items()
            }
        if isinstance(value, (list, tuple)):
            return [_json_safe(item, ancestors) for item in value]
        return _json_safe(_encode_object(value), ancestors)
    except Exception:
        # Encoding raised, iterating the container raised, or nesting reached
        # the recursion limit (RecursionError): only this value degrades.
        return _placeholder(value)
    finally:
        ancestors.discard(id(value))


def _cap_string(value: str) -> str:
    cut = len(value) - MAX_STRING_FIELD_CHARS
    if cut <= 0:
        return value
    return f"{value[:MAX_STRING_FIELD_CHARS]}…[truncated {cut} chars]"


def _json_key(key: Any) -> str:
    # Every key becomes a string, so ``sort_keys`` never compares mixed types.
    if isinstance(key, str):
        return key
    if key is None or isinstance(key, (int, float)):
        # The text ``json.dumps`` writes for such a key (``NaN`` for a NaN).
        return json.dumps(key)
    return str(key)
