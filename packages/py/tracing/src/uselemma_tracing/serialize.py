"""Encode trace content as JSON that ingest accepts.

Ingest parses the body with ``JSON.parse``, so a non-finite float is sent as
``null``, as ``JSON.stringify`` does. A value that can't be encoded, such as a
reference cycle or an object whose ``str()`` raises, becomes a placeholder in
its own field, so one bad value never drops the trace.
"""

from __future__ import annotations

import json
import math
from typing import Any


def dumps_json(
    value: Any,
    *,
    separators: tuple[str, str] | None = None,
    sort_keys: bool = False,
) -> str:
    try:
        # The C encoder handles the common payload; only one it rejects pays
        # for the Python walk below.
        return json.dumps(
            value,
            default=_encode_object,
            allow_nan=False,
            separators=separators,
            sort_keys=sort_keys,
        )
    except Exception:
        return json.dumps(
            _json_safe(value, set()),
            allow_nan=False,
            separators=separators,
            sort_keys=sort_keys,
        )


def _encode_object(value: Any) -> Any:
    """What a value that isn't a JSON type is sent as."""
    return str(value)


def _placeholder(value: Any) -> str:
    return f"[unserializable: {type(value).__name__}]"


def _json_safe(value: Any, ancestors: set[int]) -> Any:
    """``value`` as JSON types, degrading only the parts ``json.dumps`` rejects."""
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if value is None or isinstance(value, (str, int)):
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
        try:
            encoded = _encode_object(value)
        except Exception:
            return _placeholder(value)
        return _json_safe(encoded, ancestors)
    finally:
        ancestors.discard(id(value))


def _json_key(key: Any) -> str:
    # Every key becomes a string, so ``sort_keys`` never compares mixed types.
    if isinstance(key, str):
        return key
    if key is None or isinstance(key, int) or (
        isinstance(key, float) and math.isfinite(key)
    ):
        # The text ``json.dumps`` writes for such a key.
        return json.dumps(key)
    try:
        return str(key)
    except Exception:
        return _placeholder(key)
