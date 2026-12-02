from __future__ import annotations

import os

_debug_mode_enabled = False


def _is_env_flag_enabled(name: str) -> bool:
    """Accepts ``"1"`` (preferred) and ``"true"`` (backwards compatible). Case-sensitive."""
    value = os.environ.get(name)
    return value == "1" or value == "true"


def enable_debug_mode() -> None:
    global _debug_mode_enabled
    _debug_mode_enabled = True


def disable_debug_mode() -> None:
    global _debug_mode_enabled
    _debug_mode_enabled = False


def is_debug_mode_enabled() -> bool:
    return _debug_mode_enabled or _is_env_flag_enabled("LEMMA_DEBUG")


def is_debug_verify_enabled() -> bool:
    """Whether ``LEMMA_DEBUG_VERIFY`` is set.

    The flag no longer makes a request: arrival verification was removed, and
    the SDK logs ``DEBUG_VERIFY_REMOVED_MESSAGE`` once instead.
    """
    return _is_env_flag_enabled("LEMMA_DEBUG_VERIFY")


DEBUG_VERIFY_REMOVED_MESSAGE = (
    "arrival verification was removed, so LEMMA_DEBUG_VERIFY makes no request. "
    'A "trace sent" line with status 201 means Lemma ingest accepted the trace; '
    "confirm it on your project's Traces page in the Lemma dashboard."
)

_debug_verify_removed_noted = False


def _note_debug_verify_removed_once() -> None:
    """Log ``DEBUG_VERIFY_REMOVED_MESSAGE`` once per process, in debug mode."""
    global _debug_verify_removed_noted
    if _debug_verify_removed_noted or not is_debug_mode_enabled():
        return
    _debug_verify_removed_noted = True
    _lemma_debug("verify", DEBUG_VERIFY_REMOVED_MESSAGE)


def _reset_debug_verify_notice() -> None:
    """Forget the one-time note; used by tests that share one process."""
    global _debug_verify_removed_noted
    _debug_verify_removed_noted = False


def _lemma_debug(prefix: str, msg: str, **data: object) -> None:
    if not is_debug_mode_enabled():
        return
    if data:
        print(f"[LEMMA:{prefix}] {msg}", data)
    else:
        print(f"[LEMMA:{prefix}] {msg}")
