"""Shared ingest helpers for scripted and framework tracing tests."""

from __future__ import annotations

import json

PROJECT_ID = "10000000-0000-0000-0000-000000000001"


def parse_like_ingest(text: str):
    """``JSON.parse`` semantics: the ``NaN`` / ``Infinity`` tokens are invalid."""

    def reject(token):
        raise ValueError(f"invalid JSON token {token}")

    return json.loads(text, parse_constant=reject)


def make_transport(calls):
    def transport(url, headers, body):
        calls.append(
            {
                "url": url,
                "headers": headers,
                "body": parse_like_ingest(body.decode()),
            }
        )
        return 201, "{}"

    return transport
