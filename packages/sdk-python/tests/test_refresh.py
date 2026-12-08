"""Mirrors packages/sdk/src/refresh.test.ts: the refresh endpoint reads the manifest again in the background."""

from __future__ import annotations

from typing import Any

import anyio
import pytest
from starlette.applications import Starlette
from starlette.routing import Route
from starlette.testclient import TestClient

from app_mcp import refresh_endpoint

from .conftest import ManifestHost

pytestmark = pytest.mark.anyio


async def test_refresh_endpoint_refreshes_in_the_background(host: ManifestHost, connect: Any) -> None:
    app_mcp = connect()
    app_mcp.ready()
    app = Starlette(routes=[Route("/app-mcp/refresh", refresh_endpoint(app_mcp), methods=["GET", "POST"])])
    http = TestClient(app)

    before = len(host.requests)
    response = http.post("/app-mcp/refresh", json={"type": "app-mcp.refresh", "environment": "prod", "revision": 7})
    assert response.status_code == 202
    assert response.json() == {"revision": 7}
    assert len(host.requests) == before  # already has revision 7

    assert http.get("/app-mcp/refresh").status_code == 405

    host.publish()
    assert http.post("/app-mcp/refresh", json={"revision": 8}).status_code == 202
    with anyio.fail_after(2):
        while app_mcp.revision() != 8:
            await anyio.sleep(0.01)
    assert http.post("/app-mcp/refresh", content=b"not json").status_code == 202
