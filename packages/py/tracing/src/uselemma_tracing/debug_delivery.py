from __future__ import annotations

import re

PRODUCTION_BASE_URL = "https://api.uselemma.ai"
INGEST_PATH = "/traces/ingest"
EXPECTED_INGEST_SUCCESS_STATUS = 201


def smoke_test_confirm_hint(trace_id: str) -> str:
    """The hint a passing smoke test returns: where to confirm the trace arrived."""
    return (
        "ingest returned 201; confirm it arrived on your "
        "project's Traces page in the Lemma dashboard "
        f"(trace lemma-debug-smoke-test, ID {trace_id})"
    )


_UUID_REGEX = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    re.IGNORECASE,
)


def is_valid_project_id(project_id: str) -> bool:
    return bool(_UUID_REGEX.fullmatch(project_id))


def api_key_suffix(api_key: str) -> str:
    if len(api_key) <= 4:
        return api_key
    return f"...{api_key[-4:]}"


def build_config_warnings(base_url: str, project_id: str) -> list[str]:
    warnings: list[str] = []
    if base_url != PRODUCTION_BASE_URL:
        warnings.append(f"baseUrl is not production ({PRODUCTION_BASE_URL})")
    if not is_valid_project_id(project_id):
        warnings.append("projectId is not a valid UUID")
    return warnings


def pick_response_headers(headers: dict[str, str]) -> dict[str, str]:
    """Keys arrive lowercased by the client's transport wrapper."""
    picked: dict[str, str] = {}
    for name in ("cf-ray", "server", "date"):
        value = headers.get(name)
        if value:
            picked[name] = value
    return picked
