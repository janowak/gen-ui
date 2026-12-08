"""connect_app_mcp: reading the manifest, ETag, checks on use, retries. Mirrors packages/sdk/src/client.ts."""

from __future__ import annotations

import logging
import time
from typing import Any

import pytest

from .conftest import FIXTURE, MANIFEST_URL, ManifestHost


def wait_for(condition: Any, timeout: float = 2) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        if time.monotonic() > deadline:
            raise AssertionError("timed out")
        time.sleep(0.01)


def test_reads_the_manifest_in_the_background(host: ManifestHost, connect: Any) -> None:
    app_mcp = connect()
    assert app_mcp.ready(2)
    assert app_mcp.manifest() == FIXTURE
    assert app_mcp.revision() == 7
    assert app_mcp.instructions() == FIXTURE["instructions"]
    assert str(host.requests[0].url) == MANIFEST_URL
    assert host.requests[0].headers["accept"] == "application/json"
    assert "if-none-match" not in host.requests[0].headers


def test_sends_the_etag_and_keeps_its_copy_on_304(host: ManifestHost, connect: Any) -> None:
    app_mcp = connect()
    app_mcp.ready()
    changes: list[int] = []
    app_mcp.on_change(lambda: changes.append(app_mcp.revision()))

    app_mcp.refresh()
    assert host.requests[-1].headers["if-none-match"] == '"r7"'
    assert changes == []

    host.publish(lambda m: m["tools"][2].update(description="Rate it."))
    app_mcp.refresh()
    assert changes == [8]
    assert app_mcp.manifest()["tools"][2]["description"] == "Rate it."


def test_refresh_at_least_a_revision_it_has_sends_nothing(host: ManifestHost, connect: Any) -> None:
    app_mcp = connect()
    app_mcp.ready()
    before = len(host.requests)
    app_mcp.refresh(at_least=7)
    assert len(host.requests) == before
    app_mcp.refresh(at_least=8)
    assert len(host.requests) == before + 1


def test_keeps_the_current_copy_when_the_manifest_cant_be_read(host: ManifestHost, connect: Any, caplog: pytest.LogCaptureFixture) -> None:
    app_mcp = connect()
    app_mcp.ready()
    host.down = True
    with caplog.at_level(logging.WARNING, logger="app-mcp"):
        app_mcp.refresh()
    assert app_mcp.revision() == 7
    assert "could not read the manifest, keeping the current one" in caplog.text

    host.down = False
    host.status = 500
    app_mcp.refresh()
    assert app_mcp.revision() == 7


def test_refuses_a_manifest_in_another_format(host: ManifestHost, connect: Any, caplog: pytest.LogCaptureFixture) -> None:
    host.manifest["format"] = 2
    with caplog.at_level(logging.WARNING, logger="app-mcp"):
        app_mcp = connect()
        app_mcp.ready()
    assert app_mcp.manifest() is None
    assert "is not an app-mcp environment manifest (format 1)" in caplog.text


def test_retries_on_a_timer_while_never_read(host: ManifestHost, connect: Any) -> None:
    host.down = True
    app_mcp = connect(refresh_seconds=0.05)
    app_mcp.ready()
    assert app_mcp.manifest() is None
    host.down = False
    wait_for(lambda: app_mcp.revision() == 7)


def test_checks_an_old_copy_when_used(host: ManifestHost, connect: Any) -> None:
    app_mcp = connect(refresh_seconds=0.05)
    app_mcp.ready()
    host.publish()
    app_mcp.used()  # fresh copy: nothing
    time.sleep(0.02)
    assert app_mcp.revision() == 7
    time.sleep(0.06)
    app_mcp.used()
    wait_for(lambda: app_mcp.revision() == 8)


def test_concurrent_refreshes_share_one_check(host: ManifestHost, connect: Any) -> None:
    app_mcp = connect()
    app_mcp.ready()
    before = len(host.requests)
    for _ in range(5):
        app_mcp.refresh(wait=False)
    app_mcp.refresh()
    # The one running when they were asked for, and one after it.
    assert len(host.requests) - before <= 2
