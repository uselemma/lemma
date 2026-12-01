from __future__ import annotations

import http.server
import threading
import urllib.error
import urllib.request
from datetime import datetime, timezone

import pytest
from network_guard import TEST_LEMMA_BASE_URL

from uselemma_tracing.client import Lemma, TraceContext

PROJECT_ID = "10000000-0000-0000-0000-000000000001"


def test_blocks_the_lemma_api_and_names_the_test(network_guard, request):
    with pytest.raises(urllib.error.URLError) as raised:
        urllib.request.urlopen("https://api.uselemma.ai/traces/ingest", timeout=1)

    assert str(raised.value.reason).startswith(
        f"Blocked a lookup of api.uselemma.ai in test {request.node.nodeid}."
    )
    assert len(network_guard.take()) == 1


def test_blocks_the_lemma_api_through_httpx(network_guard):
    httpx = pytest.importorskip("httpx")

    with pytest.raises(httpx.ConnectError, match="Blocked a lookup of api.uselemma.ai"):
        httpx.post("https://api.uselemma.ai/traces/ingest", timeout=1)

    assert len(network_guard.take()) == 1


async def test_blocks_the_lemma_api_through_async_httpx(network_guard):
    httpx = pytest.importorskip("httpx")

    async with httpx.AsyncClient(timeout=1) as client:
        with pytest.raises(
            httpx.ConnectError, match="Blocked a lookup of api.uselemma.ai"
        ):
            await client.post("https://api.uselemma.ai/traces/ingest")

    assert len(network_guard.take()) == 1


def test_gives_a_client_without_base_url_the_test_base_url_and_blocks_it(network_guard):
    lemma = Lemma(api_key="key", project_id=PROJECT_ID)

    with pytest.raises(OSError, match="Blocked a request to the test base URL"):
        lemma.ingest(
            TraceContext(name="agent-run"),
            started_at=datetime(2026, 1, 1, tzinfo=timezone.utc),
        )

    blocked = network_guard.take()
    assert len(blocked) == 1
    assert blocked[0].startswith(
        f"Blocked a request to the test base URL {TEST_LEMMA_BASE_URL} in test "
    )


def test_lets_a_request_to_localhost_through(network_guard):
    class Ok(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"ok")

        def log_message(self, *args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Ok)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        port = server.server_address[1]
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=5) as response:
            assert response.read() == b"ok"
        assert network_guard.take() == []
    finally:
        server.shutdown()
        server.server_close()
