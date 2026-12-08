from __future__ import annotations

import copy
import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx2
import pytest

from app_mcp import AppMcpClient, connect_app_mcp

MANIFEST_URL = "https://assets.app-mcp.test/e/acme/prod.json"
FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "manifest.json").read_text())


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


def html(label: str) -> str:
    return f"<!doctype html><html><body>{label}</body></html>"


class ManifestHost:
    """Where an environment's manifest is served, as app-mcp writes it: one JSON file with an ETag.

    `publish` changes it and bumps the revision; `down` makes every request fail.
    """

    def __init__(self) -> None:
        self.manifest: dict[str, Any] = copy.deepcopy(FIXTURE)
        self.down = False
        self.requests: list[httpx2.Request] = []
        self.status: int | None = None  # answer every request with this status instead
        self.transport = httpx2.MockTransport(self._handle)

    @property
    def etag(self) -> str:
        return f'"r{self.manifest["revision"]}"'

    def publish(self, change: Any = None) -> None:
        if change is not None:
            change(self.manifest)
        self.manifest["revision"] += 1

    def _handle(self, request: httpx2.Request) -> httpx2.Response:
        self.requests.append(request)
        if self.down:
            raise httpx2.ConnectError("manifest host is down", request=request)
        if self.status is not None:
            return httpx2.Response(self.status)
        if request.headers.get("if-none-match") == self.etag:
            return httpx2.Response(304)
        return httpx2.Response(200, json=self.manifest, headers={"etag": self.etag})


@pytest.fixture
def host() -> ManifestHost:
    return ManifestHost()


@pytest.fixture
def connect(host: ManifestHost) -> Iterator[Any]:
    """Connects a client to `host`, closed after the test."""
    clients: list[AppMcpClient] = []

    def make(target: ManifestHost | None = None, refresh_seconds: float = 0, **options: Any) -> AppMcpClient:
        client = connect_app_mcp(MANIFEST_URL, refresh_seconds=refresh_seconds, transport=(target or host).transport, **options)
        clients.append(client)
        return client

    yield make
    for client in clients:
        client.close()
