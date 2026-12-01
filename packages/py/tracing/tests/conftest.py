from __future__ import annotations

import ipaddress
import socket
import sys

import pytest

from uselemma_tracing import off_loop
from uselemma_tracing.dropped_traces import reset_dropped_trace_warnings

# LangChain's create_agent (langchain 1.x) and openai-agents need Python 3.10+,
# so these modules can't import on the 3.9 floor.
collect_ignore = (
    ["test_langchain_framework.py", "test_openai_agents_framework.py"]
    if sys.version_info < (3, 10)
    else []
)


# Base URL every client gets in tests through LEMMA_BASE_URL. Nothing listens
# on port 9, and the network guard fails any test that connects to it.
TEST_LEMMA_BASE_URL = "http://127.0.0.1:9"
_TEST_BASE_ADDRESS = ("127.0.0.1", 9)
_OUTSIDE_A_TEST = "(outside a test)"


class BlockedNetworkError(OSError):
    """A test tried to reach a host other than localhost."""


class NetworkGuard:
    """Blocks sockets to any host but localhost and records each attempt."""

    def __init__(self) -> None:
        self.test = _OUTSIDE_A_TEST
        self.blocked: list[str] = []

    def take(self) -> list[str]:
        blocked, self.blocked = self.blocked, []
        return blocked

    def _block(self, what: str) -> BlockedNetworkError:
        message = (
            f"Blocked {what} in test {self.test}. Tests may only reach "
            "localhost: stub the transport, or give the client a local base_url."
        )
        self.blocked.append(message)
        return BlockedNetworkError(message)

    def check_lookup(self, host) -> None:
        name = host.decode() if isinstance(host, bytes) else host
        if name is not None and not _is_local_host(name):
            raise self._block(f"a lookup of {name}")

    def check_connect(self, address) -> None:
        if not isinstance(address, tuple):
            return  # A Unix socket path.
        host, port = address[0], address[1]
        if (host, port) == _TEST_BASE_ADDRESS:
            raise self._block(
                f"a request to the test base URL {TEST_LEMMA_BASE_URL}, which "
                "a client sends with neither a stubbed transport nor a base_url "
                "of its own,"
            )
        if not _is_local_host(host):
            raise self._block(f"a connection to {host}:{port}")


def _is_local_host(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        address = ipaddress.ip_address(host.split("%", 1)[0])
    except ValueError:
        return False
    mapped = getattr(address, "ipv4_mapped", None)
    return (mapped or address).is_loopback


def _install_network_guard() -> NetworkGuard:
    # Patched for the whole process, not per test: delivery threads can outlive
    # their test, and LangSmith flushes its queue at interpreter exit.
    guard = NetworkGuard()
    real_getaddrinfo = socket.getaddrinfo
    real_connect = socket.socket.connect
    real_connect_ex = socket.socket.connect_ex

    def getaddrinfo(host, *args, **kwargs):
        guard.check_lookup(host)
        return real_getaddrinfo(host, *args, **kwargs)

    def connect(sock, address):
        guard.check_connect(address)
        return real_connect(sock, address)

    def connect_ex(sock, address):
        guard.check_connect(address)
        return real_connect_ex(sock, address)

    socket.getaddrinfo = getaddrinfo
    socket.socket.connect = connect
    socket.socket.connect_ex = connect_ex
    return guard


_network_guard = _install_network_guard()


@pytest.fixture(autouse=True)
def network_guard(request, monkeypatch):
    """Fail any test that reaches a host other than localhost.

    It covers urllib, httpx and anything else built on `socket`. SDK delivery
    swallows send errors, so a blocked attempt fails the test at teardown.
    """
    monkeypatch.setenv("LEMMA_BASE_URL", TEST_LEMMA_BASE_URL)
    _network_guard.test = request.node.nodeid
    yield _network_guard
    off_loop.wait_pending()
    _network_guard.test = _OUTSIDE_A_TEST
    blocked = _network_guard.take()
    if blocked:
        pytest.fail("\n".join(blocked), pytrace=False)


@pytest.fixture(autouse=True)
def retry_sleeps(monkeypatch):
    """Record automatic-delivery retry backoff instead of waiting it out."""
    sleeps: list[float] = []
    monkeypatch.setattr("uselemma_tracing.delivery.sleep", sleeps.append)
    return sleeps


@pytest.fixture(autouse=True)
def _fresh_dropped_trace_warnings():
    """The dropped-trace warning budget is process-wide; each test starts fresh."""
    reset_dropped_trace_warnings()
    yield
    reset_dropped_trace_warnings()


@pytest.fixture(autouse=True)
def _drain_off_loop_deliveries():
    """No test leaves a handed-off delivery running into the next one."""
    yield
    off_loop.wait_pending()
