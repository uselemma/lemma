"""Blocks every socket the test suite opens to a host other than localhost."""

from __future__ import annotations

import ipaddress
import socket
from urllib.parse import urlsplit

# Base URL every client gets in tests through LEMMA_BASE_URL. The guard fails
# any test that connects to it, so a missed transport stub fails fast.
TEST_LEMMA_BASE_URL = "http://127.0.0.1:9"
_TEST_BASE = urlsplit(TEST_LEMMA_BASE_URL)
OUTSIDE_A_TEST = "(outside a test)"
_ADVICE = (
    "Tests may only reach localhost: stub the transport, or give the client a "
    "local base_url."
)


class BlockedNetworkError(OSError):
    """A test tried to reach a host other than localhost."""


class NetworkGuard:
    """Records each blocked attempt under the name of the running test."""

    def __init__(self) -> None:
        self.test = OUTSIDE_A_TEST
        self.blocked: list[str] = []

    def take(self) -> list[str]:
        blocked, self.blocked = self.blocked, []
        return blocked

    def check_lookup(self, host) -> None:
        name = host.decode() if isinstance(host, bytes) else host
        if name is not None and not _is_local_host(name):
            raise self._block(
                f"Blocked a lookup of {name} in test {self.test}. {_ADVICE}"
            )

    def check_connect(self, address) -> None:
        if not isinstance(address, tuple):
            return  # A Unix socket path.
        host, port = address[0], address[1]
        if (host, port) == (_TEST_BASE.hostname, _TEST_BASE.port):
            raise self._block(
                f"Blocked a request to the test base URL {TEST_LEMMA_BASE_URL} "
                f"in test {self.test}: a client sent it with neither a stubbed "
                "transport nor a base_url of its own."
            )
        if not _is_local_host(host):
            raise self._block(
                f"Blocked a connection to {host}:{port} in test {self.test}. {_ADVICE}"
            )

    def _block(self, message: str) -> BlockedNetworkError:
        self.blocked.append(message)
        return BlockedNetworkError(message)


def _is_local_host(host: str) -> bool:
    if host.lower() == "localhost":
        return True
    try:
        address = ipaddress.ip_address(host.split("%", 1)[0])
    except ValueError:
        return False
    mapped = getattr(address, "ipv4_mapped", None)
    return (mapped or address).is_loopback


def install_network_guard() -> NetworkGuard:
    """Patch socket lookups and connects for the rest of the process.

    Not per test: delivery threads can outlive their test, and LangSmith
    flushes its queue at interpreter exit.
    """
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
