from __future__ import annotations

import io
import json
import urllib.error
from unittest import mock

import pytest

from uselemma_tracing.client import Lemma

from uselemma_tracing.delivery import (
    INGEST_BODY_SNIPPET_CHARS,
    INGEST_MAX_ATTEMPTS,
    INGEST_RETRY_BASE_DELAY_SECONDS,
    INGEST_RETRY_MAX_DELAY_SECONDS,
    Delivered,
    DeliveryFailure,
    deliver,
    failed_before_sending,
    ingest_failure_hint,
    ingest_failure_reason,
    ingest_retry_delay_seconds,
    is_retryable_ingest_status,
    parse_retry_after_seconds,
)

LOG = {"trace_id": "trace-1", "project_id": "project-1"}


def _counting(response):
    calls = []

    def post():
        calls.append(1)
        if isinstance(response, BaseException):
            raise response
        return response

    return post, calls


def test_ingest_failure_hint():
    assert "LEMMA_API_KEY" in ingest_failure_hint(401, "")
    assert "no active subscription" in ingest_failure_hint(402, "")
    assert "rate limit" in ingest_failure_hint(429, "")
    assert ingest_failure_hint(503, "") is None


def test_ingest_failure_hint_tells_a_wrong_project_id_from_a_wrong_base_url():
    assert "LEMMA_PROJECT_ID" in ingest_failure_hint(404, '{"detail":"Project not found"}')
    # Another server, or a Lemma route other than ingest.
    for body in ("", "<html>Not Found</html>", '{"detail":"Not found"}'):
        assert "base_url" in ingest_failure_hint(404, body)


def test_a_403_has_no_hint_so_the_ingest_detail_names_the_cause():
    body = '{"detail":"Unknown tenant"}'
    assert ingest_failure_hint(403, body) is None
    assert ingest_failure_reason(403, body) == "ingest returned 403: Unknown tenant"


def test_ingest_failure_reason_puts_what_ingest_said_beside_the_hint():
    assert ingest_failure_reason(404, '{"detail":"Project not found"}') == (
        "ingest returned 404 (check LEMMA_PROJECT_ID, and that the API key can "
        "access that project): Project not found"
    )
    assert ingest_failure_reason(402, '{"detail":"Active subscription required"}') == (
        "ingest returned 402 (the organization has no active subscription): "
        "Active subscription required"
    )
    # A 400's hint already is the detail, so it isn't repeated.
    assert (
        ingest_failure_reason(400, '{"detail":"span.name is required"}')
        == "ingest returned 400 (span.name is required)"
    )
    assert ingest_failure_reason(503, "") == "ingest returned 503"


def test_ingest_failure_reason_collapses_and_cuts_a_long_detail():
    body = json.dumps({"detail": "a\nb " + "y" * 500})
    assert ingest_failure_reason(503, body) == (
        "ingest returned 503: a b " + "y" * (INGEST_BODY_SNIPPET_CHARS - 4) + "…"
    )


def test_ingest_failure_reason_does_not_repeat_the_hint():
    assert ingest_failure_reason(429, '{"detail":"Ingest rate limit exceeded"}') == (
        "ingest returned 429 (ingest rate limit exceeded; lower the trace rate if it "
        "persists)"
    )


def test_a_non_str_body_from_a_custom_transport_still_classifies_by_status():
    for body in (None, b"bad key"):
        post, calls = _counting((401, body, {}))
        result = deliver(post, LOG, max_attempts=INGEST_MAX_ATTEMPTS)
        assert isinstance(result, DeliveryFailure)
        assert len(calls) == 1
        assert result.cause.startswith("after 1 attempt: ingest returned 401 (check LEMMA_API_KEY)")


def test_ingest_failure_reason_shortens_a_body_that_is_not_ingest_json():
    page = "<html>\n  " + "x" * 500 + "</html>"
    reason = ingest_failure_reason(404, page)
    said = reason[reason.index("): ") + 3 :]
    assert said == "<html> " + "x" * (INGEST_BODY_SNIPPET_CHARS - 7) + "…"


def test_ingest_failure_hint_for_a_400_is_the_ingest_detail():
    assert (
        ingest_failure_hint(400, '{"detail":"Invalid JSON payload"}')
        == "Invalid JSON payload"
    )
    for body in ("", "<html>Bad Request</html>", '["detail"]', '{"detail":""}'):
        assert ingest_failure_hint(400, body) == "ingest rejected the payload as invalid"


def test_is_retryable_ingest_status():
    for status in (408, 429, 500, 502, 503, 504):
        assert is_retryable_ingest_status(status)
    for status in (400, 401, 403, 404, 413, 422):
        assert not is_retryable_ingest_status(status)


def test_parse_retry_after_seconds_reads_only_delta_seconds():
    assert parse_retry_after_seconds("1") == 1.0
    assert parse_retry_after_seconds("0") == 0.0
    for unusable in (None, "Wed, 21 Oct 2026 07:28:00 GMT", " ", "nan", "-1"):
        assert parse_retry_after_seconds(unusable) is None


def test_ingest_retry_delay_doubles_with_jitter():
    base = INGEST_RETRY_BASE_DELAY_SECONDS
    assert ingest_retry_delay_seconds(1, None, lambda: 0.0) == base / 2
    assert ingest_retry_delay_seconds(1, None, lambda: 1.0) == base
    assert ingest_retry_delay_seconds(2, None, lambda: 0.0) == base
    assert ingest_retry_delay_seconds(2, None, lambda: 1.0) == base * 2


def test_ingest_retry_delay_honors_retry_after_up_to_the_cap():
    base = INGEST_RETRY_BASE_DELAY_SECONDS
    assert ingest_retry_delay_seconds(1, 1.0, lambda: 0.0) == 1.0
    assert ingest_retry_delay_seconds(1, 0.0, lambda: 1.0) == base
    assert ingest_retry_delay_seconds(1, 60.0, lambda: 0.0) == INGEST_RETRY_MAX_DELAY_SECONDS


def test_deliver_returns_the_delivered_response():
    post, calls = _counting((201, "{}", {"cf-ray": "ray"}))

    assert deliver(post, LOG, max_attempts=INGEST_MAX_ATTEMPTS) == Delivered(
        status=201, headers={"cf-ray": "ray"}
    )
    assert len(calls) == 1


def test_deliver_retries_a_5xx_up_to_the_last_attempt(retry_sleeps):
    post, calls = _counting((503, "busy", {}))

    result = deliver(post, LOG, max_attempts=INGEST_MAX_ATTEMPTS)

    assert isinstance(result, DeliveryFailure)
    assert result.cause == f"after {INGEST_MAX_ATTEMPTS} attempts: ingest returned 503: busy"
    assert str(result.error) == (
        "uselemma-tracing: failed to ingest trace: ingest returned 503: busy"
    )
    assert len(calls) == INGEST_MAX_ATTEMPTS
    assert len(retry_sleeps) == INGEST_MAX_ATTEMPTS - 1


def test_deliver_does_not_retry_a_rejected_request(retry_sleeps):
    post, calls = _counting((401, "bad key", {}))

    result = deliver(post, LOG, max_attempts=INGEST_MAX_ATTEMPTS)

    assert isinstance(result, DeliveryFailure)
    assert result.cause == (
        "after 1 attempt: ingest returned 401 (check LEMMA_API_KEY): bad key"
    )
    assert len(calls) == 1
    assert retry_sleeps == []


def test_deliver_retries_a_transport_error(retry_sleeps):
    post, calls = _counting(TimeoutError("timed out"))

    result = deliver(post, LOG, max_attempts=INGEST_MAX_ATTEMPTS)

    assert isinstance(result, DeliveryFailure)
    assert isinstance(result.error, TimeoutError)
    assert result.cause == f"after {INGEST_MAX_ATTEMPTS} attempts: TimeoutError: timed out"
    assert len(calls) == INGEST_MAX_ATTEMPTS


def test_deliver_waits_out_a_parsed_retry_after(retry_sleeps):
    responses = iter([(429, "slow down", {"retry-after": "1"}), (201, "{}", {})])

    result = deliver(lambda: next(responses), LOG, max_attempts=INGEST_MAX_ATTEMPTS)

    assert isinstance(result, Delivered)
    assert retry_sleeps == [1.0]


def test_deliver_lets_base_exceptions_propagate():
    post, _calls = _counting(KeyboardInterrupt())

    with pytest.raises(KeyboardInterrupt):
        deliver(post, LOG, max_attempts=INGEST_MAX_ATTEMPTS)


def test_deliver_sends_once_when_one_attempt_is_allowed(retry_sleeps):
    post, calls = _counting((503, "busy", {}))

    result = deliver(post, LOG, max_attempts=1)

    assert isinstance(result, DeliveryFailure)
    assert len(calls) == 1
    assert retry_sleeps == []


def test_failed_before_sending_names_the_build_error():
    error = ValueError("redaction failed")

    assert failed_before_sending(error) == DeliveryFailure(
        error=error, cause="before sending: ValueError: redaction failed"
    )


def test_urllib_transport_decodes_non_utf8_http_error_body() -> None:
    raw_body = b"\xff\xfeGateway Error"
    http_err = urllib.error.HTTPError(
        url="https://api.uselemma.ai/traces/ingest",
        code=502,
        msg="Bad Gateway",
        hdrs={"Retry-After": "1"},  # type: ignore[arg-type]
        fp=io.BytesIO(raw_body),
    )
    fake_opener = mock.Mock()
    fake_opener.open.side_effect = http_err

    with mock.patch("urllib.request.build_opener", return_value=fake_opener):
        status, text, headers = Lemma._urllib_transport(
            "https://api.uselemma.ai/traces/ingest",
            {"Content-Type": "application/json"},
            b"{}",
        )

    assert status == 502
    assert "Gateway Error" in text
    assert headers["Retry-After"] == "1"


@pytest.mark.parametrize("bad_url", ["file:///etc/passwd", "ftp://example.com/ingest"])
def test_urllib_transport_rejects_non_http_schemes(bad_url: str) -> None:
    with pytest.raises(ValueError, match="unsupported ingest URL scheme"):
        Lemma._urllib_transport(bad_url, {}, b"{}")


def test_urllib_transport_does_not_follow_redirects() -> None:
    redirect_err = urllib.error.HTTPError(
        url="https://api.uselemma.ai/traces/ingest",
        code=307,
        msg="Temporary Redirect",
        hdrs={"Location": "https://evil.example.com/ingest"},  # type: ignore[arg-type]
        fp=io.BytesIO(b"redirect"),
    )
    fake_opener = mock.Mock()
    fake_opener.open.side_effect = redirect_err

    with mock.patch("urllib.request.build_opener", return_value=fake_opener):
        status, text, headers = Lemma._urllib_transport(
            "https://api.uselemma.ai/traces/ingest",
            {"Authorization": "Bearer secret"},
            b"{}",
        )

    assert status == 307
    assert text == "redirect"
    assert headers["Location"] == "https://evil.example.com/ingest"
