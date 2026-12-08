"""app-mcp client: reads an environment's manifest and keeps it in memory.

A port of `packages/sdk/src/client.ts`. Reads run on a daemon thread, so the client works the same
under `server.run()`, an ASGI server or an async main, and never delays a tool call.

The copy is checked in the background when it's used and older than `refresh_seconds`, and right
away when app-mcp calls your refresh endpoint (`refresh_endpoint`). While the manifest can't be
read, the last copy keeps serving.
"""

from __future__ import annotations

import json
import logging
import queue
import threading
import time
from collections.abc import Callable
from concurrent.futures import Future
from typing import Any

import httpx2

from .format import MANIFEST_FORMAT, Manifest, is_manifest

Listener = Callable[[], None]


class AppMcpClient:
    """Use `connect_app_mcp`."""

    def __init__(
        self,
        url: str,
        *,
        refresh_seconds: float = 60,
        timeout_seconds: float = 10,
        transport: httpx2.BaseTransport | None = None,
        logger: logging.Logger | None = None,
    ) -> None:
        self._url = url
        self._max_age = refresh_seconds
        self._logger = logger or logging.getLogger("app-mcp")
        self._http = httpx2.Client(timeout=timeout_seconds, transport=transport)
        self._manifest: Manifest | None = None
        self._etag: str | None = None
        self._checked_at = 0.0
        self._listeners: list[Listener] = []
        self._closed = threading.Event()
        self._retry: threading.Timer | None = None
        # One check at a time, on the worker thread. A refresh asked for while a check runs gets one more
        # check after it (the running one may have read the manifest before the change): `_queued`.
        self._lock = threading.Lock()
        self._running = False
        self._queued: Future[None] | None = None
        self._work: queue.SimpleQueue[Future[None] | None] = queue.SimpleQueue()
        self._thread = threading.Thread(target=self._worker, name="app-mcp", daemon=True)
        self._thread.start()
        self._initial = self._schedule()

    def ready(self, timeout: float | None = None) -> bool:
        """Blocks until the first load attempt finished, successful or not. False if `timeout` ran out first."""
        try:
            self._initial.result(timeout)
        except TimeoutError:
            return False
        return True

    def manifest(self) -> Manifest | None:
        """The current manifest, or None if it was never read."""
        return self._manifest

    def instructions(self) -> str | None:
        """The environment's MCP instructions (its own, then its workflows without params), for your
        server's own instructions (`MCPServer(name, instructions=...)`). Hosts read them when they
        connect, so a long-lived server picks up a change at its next start."""
        return self._manifest.get("instructions") if self._manifest else None

    def revision(self) -> int | None:
        """The environment revision the current manifest is at, or None before the first load."""
        return self._manifest["revision"] if self._manifest else None

    def refresh(self, at_least: int | None = None, *, wait: bool = True) -> None:
        """Reads the manifest again if it changed. Listeners run on the client's thread.

        Args:
            at_least: Do nothing when this client already has this revision.
            wait: False starts the check in the background and returns at once.
        """
        if at_least is not None and self._manifest is not None and self._manifest["revision"] >= at_least:
            return
        future = self._schedule()
        if wait:
            future.result()

    def used(self) -> None:
        """A host is using app-mcp's tools: an old copy is checked in the background, never delaying the caller."""
        if self._max_age > 0 and not self._running and time.monotonic() - self._checked_at > self._max_age:
            self.refresh(wait=False)

    def on_change(self, listener: Listener) -> Callable[[], None]:
        """Calls `listener()` when the manifest changes. Returns an unsubscribe function."""
        self._listeners.append(listener)

        def unsubscribe() -> None:
            if listener in self._listeners:
                self._listeners.remove(listener)

        return unsubscribe

    def close(self) -> None:
        """Stops checking the manifest. The last copy stays readable."""
        self._closed.set()
        if self._retry is not None:
            self._retry.cancel()
        self._listeners.clear()
        self._work.put(None)

    def __enter__(self) -> AppMcpClient:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def _schedule(self) -> Future[None]:
        """A check that starts after this call: the queued one if there is one, else a new one."""
        with self._lock:
            if self._queued is None:
                self._queued = Future()
                if self._closed.is_set():
                    self._queued.set_result(None)
                    future, self._queued = self._queued, None
                    return future
                self._work.put(self._queued)
            return self._queued

    def _worker(self) -> None:
        while True:
            future = self._work.get()
            if future is None:
                self._http.close()
                return
            with self._lock:
                self._queued = None
                self._running = True
            try:
                self._check()
            finally:
                self._running = False
                future.set_result(None)

    def _load(self) -> None:
        """Reads the manifest, sending the ETag it has so "nothing changed" comes back empty (304)."""
        headers = {"accept": "application/json"}
        if self._manifest is not None and self._etag:
            headers["if-none-match"] = self._etag
        response = self._http.get(self._url, headers=headers)
        if response.status_code == 304:
            return
        if not response.is_success:
            raise RuntimeError(f"HTTP {response.status_code} from {self._url}")
        manifest: Any = response.json()
        if not is_manifest(manifest):
            raise RuntimeError(
                f"{self._url} is not an app-mcp environment manifest (format {MANIFEST_FORMAT}); update app-mcp-sdk if app-mcp is newer"
            )
        self._etag = response.headers.get("etag")
        if self._manifest is not None and json.dumps(self._manifest, sort_keys=True) == json.dumps(manifest, sort_keys=True):
            return
        self._manifest = manifest
        for listener in list(self._listeners):
            try:
                listener()
            except Exception:
                self._logger.exception("[app-mcp] a manifest listener failed")

    def _check(self) -> None:
        self._checked_at = time.monotonic()
        try:
            self._load()
        except Exception as error:
            self._logger.warning("[app-mcp] could not read the manifest, keeping the current one: %s", error)
        # Never loaded (unreachable or wrong URL at start): retry on a timer.
        if self._manifest is None and self._max_age > 0 and not self._closed.is_set():
            self._retry = threading.Timer(self._max_age, lambda: self.refresh(wait=False))
            self._retry.daemon = True
            self._retry.start()


def connect_app_mcp(
    url: str,
    *,
    refresh_seconds: float = 60,
    timeout_seconds: float = 10,
    transport: httpx2.BaseTransport | None = None,
    logger: logging.Logger | None = None,
) -> AppMcpClient:
    """Reads an environment's manifest and keeps it in memory, once per process and environment, so
    your server lists and runs app-mcp's tools with no round trip and nothing in the call path.

    The first read starts at once, in the background; `mount_app_mcp` waits for it.

    Args:
        url: The environment manifest. `app-mcp env list` prints it for each environment
            (`https://<assets>/e/<workspace id>/<environment>.json`), `app-mcp publish --out` writes it under
            the directory you host, and `app-mcp serve` answers it at `http://localhost:4100/manifest.json`.
            The URL alone picks the environment; to serve two, connect twice.
        refresh_seconds: When app-mcp's tools are used and the copy is older than this, the manifest is
            checked in the background: one conditional request, read again only if it changed. 0 checks
            only on refresh(). While it was never read, it is also the retry interval.
        timeout_seconds: Timeout for reading the manifest.
        transport: An httpx2 transport for the requests, e.g. `httpx2.MockTransport` in tests.
        logger: Where warnings go. Default: the "app-mcp" logger.
    """
    return AppMcpClient(url, refresh_seconds=refresh_seconds, timeout_seconds=timeout_seconds, transport=transport, logger=logger)
