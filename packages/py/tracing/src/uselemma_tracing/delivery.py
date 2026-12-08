from __future__ import annotations

import json
import math
import random as _random
from dataclasses import dataclass
from time import monotonic, sleep
from typing import Any, Callable, Mapping, Union

from .debug_delivery import pick_response_headers
from .debug_mode import _lemma_debug
from .error_message import describe_error, failure_message

# Sends per ingest() call. Queue and plugin producers keep their own retry
# backlog, so ingest() sends once and raises.
INGEST_STRICT_ATTEMPTS = 1
# Sends per automatic delivery: one plus two retries. That rides out a dropped
# connection or an ingest worker restart without holding the caller for long
# while Lemma is down.
INGEST_MAX_ATTEMPTS = 3
# Per-send socket timeout for the default transport, the OTLP exporter default.
# Ingest answers once the payload is stored and enqueued, so a healthy send
# finishes well inside it; without one, a stalled connection blocks the caller
# indefinitely.
INGEST_REQUEST_TIMEOUT_SECONDS = 10.0
# Delay before the first retry; each later retry doubles it. Jitter keeps
# clients that failed together from retrying in lockstep.
INGEST_RETRY_BASE_DELAY_SECONDS = 0.5
# Cap for ordinary backoff. A 429's Retry-After can use the delivery budget.
INGEST_RETRY_MAX_DELAY_SECONDS = 2.0
# Preserve the previous worst case for retries and pending-delivery drains.
INGEST_TOTAL_TIMEOUT_SECONDS = (
    INGEST_MAX_ATTEMPTS * INGEST_REQUEST_TIMEOUT_SECONDS
    + (INGEST_MAX_ATTEMPTS - 1) * INGEST_RETRY_MAX_DELAY_SECONDS
)

# One POST of a serialized payload; the client owns the URL and credentials.
# Response header keys are lowercase.
PostIngest = Callable[[], tuple[int, str, dict[str, str]]]


@dataclass(frozen=True)
class Delivered:
    status: int
    headers: dict[str, str]


@dataclass(frozen=True)
class DeliveryFailure:
    error: Exception
    # Completes "dropped trace <id> ...".
    cause: str


DeliveryResult = Union[Delivered, DeliveryFailure]


@dataclass(frozen=True)
class _SendFailed:
    error: Exception
    reason: str
    retryable: bool
    status: int | None
    retry_after_seconds: float | None


_SendAttempt = Union[Delivered, _SendFailed]


def failed_before_sending(error: Exception) -> DeliveryFailure:
    """A payload that could not be built or shaped; nothing was sent."""
    return DeliveryFailure(error=error, cause=f"before sending: {describe_error(error)}")


def _failed_after(
    attempts: int, attempt: _SendFailed, *, ceiling: bool = False
) -> DeliveryFailure:
    suffix = (
        f" ({INGEST_TOTAL_TIMEOUT_SECONDS:g}s delivery ceiling reached)" if ceiling else ""
    )
    return DeliveryFailure(
        error=attempt.error,
        cause=f"after {attempts} attempt{'' if attempts == 1 else 's'}: {attempt.reason}{suffix}",
    )


# The ``detail`` ingest returns for a project this API key can't use.
_PROJECT_NOT_FOUND_DETAIL = "Project not found"
# How much of ingest's answer a warning repeats, ``detail`` or body.
INGEST_BODY_SNIPPET_CHARS = 200


def ingest_failure_hint(status: int, body: str) -> str | None:
    """Name the likely fix.

    Ingest answers every rejection with a JSON ``detail``, so the body tells a
    wrong project ID ("Project not found") from a ``base_url`` that reached
    some other server or path. A 403 has several narrow causes, so it gets no
    hint and its ``detail`` speaks for it.
    """
    if status == 400:
        # A 400 is never retried, so the warning carries the ``detail`` that
        # ingest returns naming what it rejected.
        return _response_detail(body) or "ingest rejected the payload as invalid"
    if status == 404:
        if _response_detail(body) == _PROJECT_NOT_FOUND_DETAIL:
            return "check LEMMA_PROJECT_ID, and that the API key can access that project"
        return "base_url likely wrong: the response isn't from Lemma's ingest API"
    hints = {
        401: "check LEMMA_API_KEY",
        402: "the organization has no active subscription",
        429: "ingest rate limit exceeded; lower the trace rate if it persists",
    }
    return hints.get(status)


def ingest_response_summary(body: str) -> str | None:
    """What ingest said: its ``detail``, or the start of a body that isn't
    ingest's JSON, such as another server's error page."""
    if not isinstance(body, str):
        # A custom transport may return something else; the status still
        # classifies the failure.
        return None
    return _response_detail(body) or _clip(body)


def _clip(text: str) -> str | None:
    """One line, cut at ``INGEST_BODY_SNIPPET_CHARS`` characters: a server
    that isn't ingest controls this text, so it never floods a warning."""
    line = " ".join(text.split())
    if not line:
        return None
    if len(line) > INGEST_BODY_SNIPPET_CHARS:
        return f"{line[:INGEST_BODY_SNIPPET_CHARS]}…"
    return line


def ingest_failure_hints(status: int, body: str) -> list[str]:
    """The smoke test's hints for a rejection: the hint, then what ingest
    said, unless the hint already says it."""
    hint = ingest_failure_hint(status, body)
    summary = ingest_response_summary(body)
    hints = [hint] if hint else []
    if summary and not _repeats(hint, summary):
        hints.append(f"ingest said: {summary}")
    return hints


def _repeats(hint: str | None, summary: str) -> bool:
    """Whether ``hint`` already says ``summary``, as a 400's or a 429's does."""
    return bool(hint) and summary.lower() in hint.lower()


def ingest_failure_reason(status: int, body: str) -> str:
    """Complete "dropped trace <id> after N attempts: ..." for a rejection:
    the status, the hint, and what ingest said, unless the hint already is
    that."""
    hint = ingest_failure_hint(status, body)
    summary = ingest_response_summary(body)
    reason = f"ingest returned {status}"
    if hint:
        reason += f" ({hint})"
    if summary and not _repeats(hint, summary):
        reason += f": {summary}"
    return reason


def _response_detail(body: str) -> str | None:
    try:
        parsed = json.loads(body)
    except (TypeError, ValueError):
        return None
    detail = parsed.get("detail") if isinstance(parsed, dict) else None
    return _clip(detail) if isinstance(detail, str) else None


def is_retryable_ingest_status(status: int) -> bool:
    """Statuses where resending the same payload can succeed.

    A resend after a success the client never saw is harmless: ingest skips
    stored span IDs.
    """
    return status == 408 or status == 429 or status >= 500


def parse_retry_after_seconds(value: str | None) -> float | None:
    """Only the delta-seconds form; an HTTP-date falls back to backoff."""
    if value is None or not value.strip():
        return None
    try:
        seconds = float(value)
    except ValueError:
        return None
    return seconds if math.isfinite(seconds) and seconds >= 0 else None


def ingest_retry_delay_seconds(
    retry: int,
    retry_after_seconds: float | None,
    random: Callable[[], float] = _random.random,
) -> float:
    """Delay before retry number ``retry`` (1-based)."""
    backoff = INGEST_RETRY_BASE_DELAY_SECONDS * 2 ** (retry - 1)
    jittered = backoff / 2 + random() * (backoff / 2)
    return max(min(INGEST_RETRY_MAX_DELAY_SECONDS, jittered), retry_after_seconds or 0.0)


def _send_once(post: PostIngest, log_fields: Mapping[str, Any]) -> _SendAttempt:
    """Send once and classify the outcome.

    Classification sits inside the ``try``, so whatever a custom transport
    returns or raises becomes a failed attempt instead of an exception.
    """
    try:
        status, text, headers = post()
        if 200 <= status < 300:
            return Delivered(status=status, headers=headers)
        hint = ingest_failure_hint(status, text)
        _lemma_debug(
            "client",
            "trace ingest failed",
            **log_fields,
            status=status,
            body=text,
            **pick_response_headers(headers),
            **({"hint": hint} if hint else {}),
        )
        retry_after = parse_retry_after_seconds(headers.get("retry-after"))
        if status != 429 and retry_after is not None:
            retry_after = min(INGEST_RETRY_MAX_DELAY_SECONDS, retry_after)
        return _SendFailed(
            error=RuntimeError(
                "uselemma-tracing: failed to ingest trace: "
                + ingest_failure_reason(status, text)
            ),
            reason=ingest_failure_reason(status, text),
            retryable=is_retryable_ingest_status(status),
            status=status,
            retry_after_seconds=retry_after,
        )
    except Exception as exc:
        _lemma_debug(
            "client", "trace ingest failed", **log_fields, error=failure_message(exc)
        )
        return _SendFailed(
            error=exc,
            reason=describe_error(exc),
            retryable=True,
            status=None,
            retry_after_seconds=None,
        )


def deliver(
    post: PostIngest, log_fields: Mapping[str, Any], *, max_attempts: int
) -> DeliveryResult:
    """Send up to ``max_attempts`` times, bounding rate-limited retries."""
    # Leave room for the next send's full timeout. A custom transport owns
    # its timeout, so the SDK can bound waits between sends only.
    latest_retry = (
        monotonic() + INGEST_TOTAL_TIMEOUT_SECONDS - INGEST_REQUEST_TIMEOUT_SECONDS
    )
    extended_backoff = False
    attempts = 0
    while True:
        attempts += 1
        attempt = _send_once(post, log_fields)
        if isinstance(attempt, Delivered):
            return attempt
        if not attempt.retryable or attempts >= max_attempts:
            return _failed_after(attempts, attempt)
        delay = ingest_retry_delay_seconds(attempts, attempt.retry_after_seconds)
        check_budget = extended_backoff or (
            attempt.status == 429 and attempt.retry_after_seconds is not None
        )
        if check_budget and monotonic() + delay > latest_retry:
            return _failed_after(attempts, attempt, ceiling=True)
        _lemma_debug(
            "client",
            "retrying trace ingest",
            **log_fields,
            attempt=attempts,
            max_attempts=max_attempts,
            delay_seconds=delay,
        )
        sleep(delay)
        if check_budget and monotonic() > latest_retry:
            return _failed_after(attempts, attempt, ceiling=True)
        extended_backoff = extended_backoff or delay > INGEST_RETRY_MAX_DELAY_SECONDS
