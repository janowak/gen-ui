"""`mount_app_mcp`: puts app-mcp's tools, `ui://` documents and workflow prompts on your MCPServer.

A port of `packages/sdk/src/mount.ts`. The tools run here, from the environment's manifest: no call
leaves your server. app-mcp's views call your own tools through the host.
"""

from __future__ import annotations

import asyncio
import logging
import threading
import weakref
from collections.abc import Awaitable, Callable
from typing import Any

from mcp.server.mcpserver import MCPServer
from mcp.server.subscriptions import PromptsListChanged, ResourcesListChanged, SubscriptionBus, ToolsListChanged

from .client import AppMcpClient
from .serve import SurfaceChange, serve_manifest

_logger = logging.getLogger("app-mcp")


class AppMcpHandle:
    """What `mount_app_mcp` returns."""

    def __init__(self, tools: Callable[[], list[str]], close: Callable[[], None]):
        self._tools = tools
        self._close = close

    def tools(self) -> list[str]:
        """app-mcp tools currently on the server."""
        return self._tools()

    def close(self) -> None:
        """Stops watching the manifest. The tools stay on the server as they are."""
        self._close()


class _Notifier:
    """Sends tools/resources/prompts list_changed to every connected client, from any thread.

    Handshake-era (2025-11-25) clients get notifications on their connection; 2026-07-28 clients
    get them through `subscriptions/listen`, i.e. the server's subscription bus.
    """

    def __init__(self, server: MCPServer, bus: SubscriptionBus | None):
        # MCPServer keeps the bus it builds private; pass `bus=` (the one given to MCPServer) to avoid relying on it.
        self._bus = bus if bus is not None else getattr(server, "_subscriptions", None)
        self._connections: weakref.WeakKeyDictionary[Any, asyncio.AbstractEventLoop] = weakref.WeakKeyDictionary()
        self._loop: asyncio.AbstractEventLoop | None = None

    async def middleware(self, ctx: Any, call_next: Callable[[Any], Awaitable[Any]]) -> Any:
        try:
            self._loop = asyncio.get_running_loop()
        except RuntimeError:  # not asyncio: notifications are not supported
            return await call_next(ctx)
        result = await call_next(ctx)
        if ctx.method == "initialize":
            # One initialize per handshake-era connection. The request's session only exposes the
            # connection (whose standalone stream carries notifications) privately.
            connection = getattr(ctx.session, "_connection", None)
            if connection is not None:
                self._connections[connection] = self._loop
            # MCPServer advertises listChanged: false on handshake-era connections; this server does send them.
            capabilities = result.get("capabilities") if isinstance(result, dict) else None
            for kind in ("tools", "resources", "prompts"):
                if isinstance(capabilities, dict) and isinstance(capabilities.get(kind), dict):
                    capabilities[kind]["listChanged"] = True
        return result

    def notify(self, change: SurfaceChange) -> None:
        """Schedules the notifications on the server's event loop. Safe to call from any thread."""
        for connection, loop in list(self._connections.items()):
            self._schedule(loop, self._send_connection(connection, change))
        if self._loop is not None and self._bus is not None:
            self._schedule(self._loop, self._publish(change))

    @staticmethod
    def _schedule(loop: asyncio.AbstractEventLoop, coroutine: Any) -> None:
        if loop.is_closed():
            coroutine.close()
            return
        asyncio.run_coroutine_threadsafe(coroutine, loop)

    @staticmethod
    async def _send_connection(connection: Any, change: SurfaceChange) -> None:
        # Connection.notify drops messages for closed streams instead of raising.
        if change.tools:
            await connection.send_tool_list_changed()
        if change.resources:
            await connection.send_resource_list_changed()
        if change.prompts:
            await connection.send_prompt_list_changed()

    async def _publish(self, change: SurfaceChange) -> None:
        assert self._bus is not None
        if change.tools:
            await self._bus.publish(ToolsListChanged())
        if change.resources:
            await self._bus.publish(ResourcesListChanged())
        if change.prompts:
            await self._bus.publish(PromptsListChanged())


def mount_app_mcp(
    server: MCPServer,
    app_mcp: AppMcpClient,
    *,
    watch: bool = False,
    bus: SubscriptionBus | None = None,
) -> AppMcpHandle:
    """Puts app-mcp's tools (render_form, render_chart, render_view, render_<component>), their `ui://`
    documents and the workflow prompts on your server, next to your own tools. They run here, from the
    environment's manifest: no call leaves your server.

    Blocks until the client's first read of the manifest, so call it before `server.run()`. If the
    manifest could not be read, nothing is mounted yet; with `watch`, it is once it can be.

    Args:
        server: The MCPServer that also serves your data and submit tools.
        app_mcp: From `connect_app_mcp`, once per process and environment: its URL picks the environment this server serves.
        watch: Long-lived servers: re-sync when the manifest changes (a publish, a theme, instructions or
            workflow save) and notify clients with list_changed. Leave off for per-request servers.
        bus: The SubscriptionBus passed to MCPServer(subscriptions=...), used for watch notifications to
            2026-07-28 clients. Defaults to the server's own bus.
    """
    app_mcp.ready()
    served = serve_manifest(server, on_use=app_mcp.used)
    lock = threading.RLock()

    def sync() -> SurfaceChange:
        manifest = app_mcp.manifest()
        with lock:
            return served.update(manifest) if manifest is not None else SurfaceChange(False, False, False)

    sync()
    cleanup: list[Callable[[], None]] = []
    if watch:
        notifier = _Notifier(server, bus)
        server.middleware.append(notifier.middleware)
        cleanup.append(lambda: server.middleware.remove(notifier.middleware))

        def on_change() -> None:
            try:
                change = sync()
                if change.tools or change.resources or change.prompts:
                    notifier.notify(change)
            except Exception as error:
                _logger.warning("[app-mcp] could not update app-mcp's tools: %s", error)

        cleanup.append(app_mcp.on_change(on_change))

    def close() -> None:
        while cleanup:
            cleanup.pop()()

    return AppMcpHandle(tools=served.tools, close=close)


__all__ = ["AppMcpHandle", "mount_app_mcp"]
