"""app-mcp for Python MCP servers: forms, charts, views and registry components rendered as MCP Apps.

    from mcp.server.mcpserver import MCPServer
    from app_mcp import connect_app_mcp, mount_app_mcp

    app_mcp = connect_app_mcp("https://<assets>/e/<workspace>/<environment>.json")
    server = MCPServer("acme")
    mount_app_mcp(server, app_mcp)
"""

from .client import AppMcpClient, connect_app_mcp
from .format import COMPONENT_LINE_TEMPLATE, MANIFEST_FORMAT, RESOURCE_MIME_TYPE, Manifest
from .mount import AppMcpHandle, mount_app_mcp
from .refresh import refresh_endpoint
from .serve import ServedManifest, SurfaceChange, serve_manifest

__all__ = [
    "COMPONENT_LINE_TEMPLATE",
    "MANIFEST_FORMAT",
    "RESOURCE_MIME_TYPE",
    "AppMcpClient",
    "AppMcpHandle",
    "Manifest",
    "ServedManifest",
    "SurfaceChange",
    "connect_app_mcp",
    "mount_app_mcp",
    "refresh_endpoint",
    "serve_manifest",
]
