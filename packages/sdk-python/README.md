# app-mcp-sdk (Python)

app-mcp for Python MCP servers. `mount_app_mcp` puts app-mcp's tools (`render_form`, `render_chart`, `render_view` and your registry components as `render_<name>`), their `ui://` views and the workflow prompts on an `MCPServer` from the official [`mcp`](https://pypi.org/project/mcp/) SDK (2.3+). Each tool is shown as an MCP App inside the AI client.

The tools run on your server, from the environment's manifest: one JSON file app-mcp writes on every change, next to the views' static files. No call leaves your server and there is no token: the manifest holds the tool definitions, their documents and how each tool runs. app-mcp's views call your own tools through the host. It works the same as `@app-mcp/sdk` for Node.

```python
from mcp.server.mcpserver import MCPServer
from app_mcp import connect_app_mcp, mount_app_mcp

app_mcp = connect_app_mcp("https://<assets>/e/<workspace id>/prod.json")  # once per process
app_mcp.ready()

server = MCPServer("acme", instructions=app_mcp.instructions())

@server.tool(description="Search customers by name. Returns { items: [{ id, name }] }.")
async def search_customers(query: str | None = None) -> dict: ...

@server.tool(description="Create an order. Returns { ok, message } or { ok: false, fieldErrors }.")
async def create_order(customer: str, notes: str | None = None) -> dict: ...

mount_app_mcp(server, app_mcp)
server.run("streamable-http")
```

The model can now call `render_form` with a field whose options come from `search_customers`, and a `submit` that calls `create_order`.

## Options

`connect_app_mcp(url, refresh_seconds=60, timeout_seconds=10, transport=None, logger=None)`:

| Option | |
|---|---|
| `url` | The environment manifest. `app-mcp env list` prints it for each environment (`https://<assets>/e/<workspace id>/<environment>.json`), `app-mcp publish --out` writes it under the directory you host, and `app-mcp serve` answers it at `http://localhost:4100/manifest.json`. The URL picks the environment. |
| `refresh_seconds` | When app-mcp's tools are used and the copy is older than this, the manifest is checked in the background: one conditional request (`If-None-Match`), read again only if it changed. `0` checks only on `refresh()`. While the manifest was never read, it is also the retry interval. |
| `timeout_seconds` | Timeout for reading the manifest. |
| `transport` | An `httpx2` transport, e.g. `httpx2.MockTransport` in tests. |

The client: `ready(timeout=None)` waits for the first read, `manifest()`, `instructions()` (for your server's own instructions), `revision()`, `refresh(at_least=None, wait=True)`, `used()`, `on_change(listener)` and `close()`.

One client serves one environment. A process that serves two environments calls `connect_app_mcp` twice.

`mount_app_mcp(server, app_mcp, watch=False, bus=None)`:

| Option | |
|---|---|
| `watch` | For long-lived servers: re-sync when the manifest changes (a publish, a theme, instructions or workflow save), and tell clients with `list_changed`. |
| `bus` | The `SubscriptionBus` you passed to `MCPServer(subscriptions=...)`, used for `watch` notifications to 2026-07-28 clients. |

`mount_app_mcp` is synchronous. It waits for the first read of the manifest, so call it before `server.run()`. `serve_manifest(server)` is the part underneath: register a manifest you read yourself with its `update(manifest)`.

`refresh_endpoint(app_mcp)`: a Starlette endpoint app-mcp calls after every publish, theme, instructions or workflow change, so your server serves it right away instead of at its next check. It answers 202 and reads the manifest in the background; a call naming a revision the client already has does nothing.

```python
from app_mcp import refresh_endpoint

server.custom_route("/app-mcp/refresh", methods=["POST"])(refresh_endpoint(app_mcp))
```

Register its URL: `app-mcp env set prod --refresh-url https://mcp.acme.com/app-mcp/refresh`.

## How it works

- **Reading:** the manifest is read on a daemon thread and kept in memory, so `tools/list`, resource reads and tool calls cost no round trip. A check sends the ETag it has; `304` means nothing changed. While the manifest can't be read, the last copy keeps serving. A manifest in another `format` than 1 is refused: update this package.
- **Calls:** each tool runs here. Arguments are checked against the tool's JSON Schema (`jsonschema`); a mistake comes back as an error the model can fix ("Invalid arguments for render_form: ..."). `render_view` also checks every part: that it exists, its props against the part's schema, and children only where a part takes them. Where the manifest says the server has no data tools, a form or chart that would call one is refused. A result carries a fresh view id, the theme and that flag in `_meta`.
- **Schemas:** tools keep the manifest's JSON Schemas. `MCPServer` has no public way to give `add_tool` a JSON Schema, so `mount_app_mcp` registers each tool with `add_tool` and then sets the registered tool's `parameters`, through `server._tool_manager`. It has no `remove_resource` either: a document a newer manifest drops is taken out of `server._resource_manager`.
- **Old messages:** older lines of a component (`ui://app-mcp/c/<name>/<line>`) are read from the manifest's `lines` through a resource template, with their own `_meta` (CSP).
- **Notifications:** in watch mode, `list_changed` reaches clients in two ways. 2025-11-25 (handshake) clients get it on their connection, which is tracked from `initialize`. 2026-07-28 clients get it through `subscriptions/listen`. Pass `bus=` if your server runs replicas behind a shared bus.

## Development

```bash
uv run pytest
```

The tests serve `tests/fixtures/manifest.json`, a manifest built with `buildManifest` from `@app-mcp/runtime`, through `httpx2.MockTransport`.

## Example

`examples/demo_server.py` is `apps/demo` in Python: the same mock company tools plus `mount_app_mcp` and the refresh endpoint, on port 3002.

```bash
APP_MCP_MANIFEST_URL=http://localhost:4100/manifest.json uv run python examples/demo_server.py
```

Open the playground against it at `http://localhost:5173/?server=http://localhost:3002/mcp`.
