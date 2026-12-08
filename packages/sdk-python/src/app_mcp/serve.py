"""`serve_manifest`: registers an environment manifest on an MCPServer and runs its tools here.

A port of `packages/sdk/src/serve.ts`. Nothing is forwarded anywhere: the manifest has everything a
call needs. Arguments are checked against each tool's JSON Schema (`inputSchema`) with `jsonschema`.
"""

from __future__ import annotations

import json
import re
import uuid
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Any

from jsonschema import Draft202012Validator
from jsonschema.exceptions import ValidationError
from jsonschema.protocols import Validator
from jsonschema.validators import validator_for
from mcp.server.mcpserver import Context, MCPServer
from mcp.server.mcpserver.exceptions import ResourceNotFoundError
from mcp.server.mcpserver.prompts.base import Prompt as ServerPrompt
from mcp.server.mcpserver.prompts.base import PromptArgument
from mcp.server.mcpserver.resources import FunctionResource
from mcp.types import CallToolResult, TextContent

from .format import (
    COMPONENT_LINE_TEMPLATE,
    NO_DATA_TOOLS_META_KEY,
    RESOURCE_MIME_TYPE,
    THEME_META_KEY,
    VIEW_CONTENT_KEY,
    VIEW_ID_META_KEY,
    Manifest,
    check_view,
    prompt_message,
)

_LINE_URI = re.compile(r"^ui://app-mcp/c/([^/]+)/([^/]+)$")


@dataclass(frozen=True)
class SurfaceChange:
    """What changed on the server with an update, so a long-lived server can tell its clients."""

    tools: bool
    resources: bool
    prompts: bool


class ServedManifest:
    """An environment manifest served from an MCP server: `update` swaps in a newer manifest; `remove` takes it all off."""

    def __init__(self, update: Callable[[Manifest], SurfaceChange], tools: Callable[[], list[str]], remove: Callable[[], None]):
        self.update = update
        self._tools = tools
        self.remove = remove

    def tools(self) -> list[str]:
        """app-mcp tools currently on the server."""
        return self._tools()


def _validator(schema: Mapping[str, Any]) -> Validator:
    cls = validator_for(schema, default=Draft202012Validator)
    return cls(schema)


def _line(error: ValidationError, message: str | None = None) -> str:
    path = ".".join(str(key) for key in error.absolute_path)
    message = message or error.message
    return f"{path}: {message}" if path else message


def _explain(error: ValidationError) -> list[str]:
    """One error as readable lines. anyOf/oneOf (a field's type, a chart's data) say only "not valid under
    any of the given schemas": a wrong tag (`type`) lists the tags; else the closest branch says what to fix."""
    if not error.context:
        return [_line(error)]
    branches: dict[Any, list[ValidationError]] = {}
    for sub in error.context:
        branches.setdefault(sub.relative_schema_path[0], []).append(sub)
    groups = list(branches.values())
    tags = [next((e for e in g if e.validator in ("const", "enum") and len(e.relative_path) == 1), None) for g in groups]
    if all(tags) and len({tuple(t.relative_path) for t in tags if t}) == 1:
        allowed: list[Any] = []
        for tag in tags:
            assert tag is not None
            allowed += [tag.validator_value] if tag.validator == "const" else list(tag.validator_value)
        first = tags[0]
        assert first is not None
        return [_line(first, f"{first.instance!r} is not one of {allowed!r}")]
    # Branches with the right tag first; then the one with the fewest, deepest errors.
    candidates = [g for g, tag in zip(groups, tags) if tag is None] or groups
    best = min(candidates, key=lambda g: (len(g), -max(len(e.absolute_path) for e in g)))
    return [line for sub in best for line in _explain(sub)]


def _issues(validator: Validator, value: Any) -> list[str]:
    """The validator's errors as one readable line each."""
    return [line for error in validator.iter_errors(value) for line in _explain(error)]


def _error(text: str) -> CallToolResult:
    return CallToolResult(content=[TextContent(type="text", text=text)], is_error=True)


def _invalid(tool: str, problems: list[str]) -> CallToolResult:
    lines = "\n".join(f"- {p}" for p in problems)
    return _error(f"Invalid arguments for {tool}:\n{lines}\nFix them and call {tool} again.")


def tool_uses(kind: str, spec: Mapping[str, Any]) -> list[str]:
    """What a form or chart makes its view call: tool-backed fields, the submit tool or a chart source."""
    if kind == "form":
        uses = [
            f'field "{f["name"]}" ({f["source"]["toolName"]})'
            for f in spec["fields"]
            if f.get("type") in ("resource_select", "resource_multiselect")
        ]
        if spec.get("submit"):
            uses.append(f"submit ({spec['submit']['toolName']})")
        return uses
    data = spec.get("data")
    return [f"data.source ({data['source']['toolName']})"] if isinstance(data, dict) and "source" in data else []


def _no_data_tools(uses: list[str], tool: str) -> CallToolResult:
    return _error(
        f"This server has no data tools, so {', '.join(uses)} cannot work. Pass options and data inline, leave out submit, and call {tool} again."
    )


Mounted = dict[str, str]
"""Registered items by name, with the JSON they were registered from."""


def _key(item: Any) -> str:
    return json.dumps(item, sort_keys=True)


def _mirror(mounted: Mounted, wanted: dict[str, Any], register: Callable[[Any], None], remove: Callable[[str], None]) -> bool:
    """Brings registered items in line with `wanted`, re-registering any whose definition changed. Returns True if anything changed."""
    changed = False
    for name, key in list(mounted.items()):
        if name in wanted and _key(wanted[name]) == key:
            continue
        remove(name)
        del mounted[name]
        changed = True
    for name, item in wanted.items():
        if name in mounted:
            continue
        register(item)
        mounted[name] = _key(item)
        changed = True
    return changed


def serve_manifest(server: MCPServer, *, on_use: Callable[[], None] | None = None) -> ServedManifest:
    """Registers an environment manifest on an MCP server: its tools, which run here, the documents they
    render into, older component lines for messages rendered earlier, and the workflow prompts.

    Call `update(manifest)` with each manifest to serve.

    Args:
        server: The MCPServer that also serves your data and submit tools.
        on_use: Called whenever one of the manifest's tools, documents or prompts is used.
    """
    tools: Mounted = {}
    resources: Mounted = {}
    prompts: Mounted = {}
    state: dict[str, Any] = {"current": None, "template": False}

    def current() -> Manifest | None:
        return state["current"]

    def used() -> None:
        if on_use is not None:
            on_use()

    def rendered(text: str) -> CallToolResult:
        """What every render result carries: a fresh render id (views key their saved state by it), the theme and the no-data-tools flag."""
        view_id = str(uuid.uuid4())
        manifest = current() or {}
        meta: dict[str, Any] = {VIEW_ID_META_KEY: view_id}
        if manifest.get("dataTools") is False:
            meta[NO_DATA_TOOLS_META_KEY] = True
        if manifest.get("theme"):
            meta[THEME_META_KEY] = manifest["theme"]
        return CallToolResult(
            content=[TextContent(type="text", text=text)],
            structured_content={VIEW_CONTENT_KEY: {"id": view_id}},
            _meta=meta,
        )

    def runner(tool: Mapping[str, Any]) -> Callable[[dict[str, Any]], CallToolResult]:
        """How one tool runs, with its validators compiled once."""
        name: str = tool["name"]
        run: Mapping[str, Any] = tool.get("run") or {}
        kind = run.get("kind")
        arguments = _validator(tool.get("inputSchema") or {})
        parts: list[Mapping[str, Any]] = list(run.get("parts") or []) if kind == "view" else []
        props = {part["name"]: _validator(part.get("props") or {}) for part in parts}

        def call(args: dict[str, Any]) -> CallToolResult:
            if kind not in ("form", "chart", "component", "view"):
                return _error(f"{name} has a kind of run this SDK doesn't know. Update app-mcp-sdk.")
            problems = _issues(arguments, args)
            if problems:
                return _invalid(name, problems)
            data_tools = (current() or {}).get("dataTools") is not False
            if kind == "form":
                uses = [] if data_tools else tool_uses("form", args)
                if uses:
                    return _no_data_tools(uses, name)
                count = len(args["fields"])
                fields = f"{count} field{'' if count == 1 else 's'}"
                then = (
                    f"When the user submits, the form calls {args['submit']['toolName']} and you receive the submitted values and result in context."
                    if args.get("submit")
                    else "When the user submits, the values arrive as a message."
                )
                title = f' "{args["title"]}"' if args.get("title") else ""
                return rendered(f"Showing form{title} ({fields}). {then}")
            if kind == "chart":
                uses = [] if data_tools else tool_uses("chart", args)
                if uses:
                    return _no_data_tools(uses, name)
                data = args["data"]
                what = f"data from {data['source']['toolName']}" if "source" in data else "the provided data"
                title = f' "{args["title"]}"' if args.get("title") else ""
                return rendered(f"Showing {args['type']} chart{title} with {what}.")
            if kind == "component":
                return rendered(f"Showing {run.get('title')}.")
            problems = check_view(args, parts, lambda part, values: _issues(props[part["name"]], values))
            if problems:
                lines = "\n".join(f"- {p}" for p in problems)
                return _error(f"The view was not shown:\n{lines}\nFix it and call {name} again.")
            names = ", ".join(dict.fromkeys(part["component"] for part in args["parts"]))
            title = f' "{args["title"]}"' if args.get("title") else ""
            return rendered(f"Showing view{title} ({names}).")

        return call

    def register_tool(tool: Mapping[str, Any]) -> None:
        call = runner(tool)

        async def handle(ctx: Context) -> CallToolResult:
            used()
            params = ctx.request_context.params or {}
            arguments = params.get("arguments") if isinstance(params, Mapping) else getattr(params, "arguments", None)
            return call(dict(arguments) if isinstance(arguments, Mapping) else {})

        server.add_tool(
            handle,
            name=tool["name"],
            title=tool.get("title"),
            description=tool.get("description"),
            meta=tool.get("_meta"),
            structured_output=False,
        )
        # MCPServer derives input schemas from function signatures and has no public way to pass a JSON
        # Schema to add_tool; the registered tool's `parameters` is the schema tools/list advertises.
        registered = server._tool_manager.get_tool(tool["name"])  # pyright: ignore[reportPrivateUsage]
        assert registered is not None
        registered.parameters = dict(tool.get("inputSchema") or {})

    def register_resource(resource: Mapping[str, Any]) -> None:
        def read() -> str:
            used()
            return resource["text"]

        server.add_resource(
            FunctionResource(uri=resource["uri"], name=resource["name"], mime_type=RESOURCE_MIME_TYPE, meta=resource.get("_meta"), fn=read)
        )

    def remove_resource(uri: str) -> None:
        # MCPServer has no remove_resource.
        server._resource_manager._resources.pop(uri, None)  # pyright: ignore[reportPrivateUsage]

    def register_prompt(prompt: Mapping[str, Any]) -> None:
        def message(**values: Any) -> str:
            used()
            return prompt_message(prompt, {k: v if v is None else str(v) for k, v in values.items()})

        server.add_prompt(
            ServerPrompt(
                name=prompt["name"],
                title=prompt.get("title"),
                description=prompt.get("description"),
                arguments=[
                    PromptArgument(name=a["name"], description=a.get("description"), required=bool(a.get("required")))
                    for a in prompt.get("arguments", [])
                ],
                fn=message,
            )
        )

    def find(uri: str) -> Mapping[str, Any] | None:
        """A document of the manifest: a current one, or an older component line."""
        manifest = current()
        if manifest is None:
            return None
        found = next((r for r in manifest["resources"] if r["uri"] == uri), None)
        line = _LINE_URI.match(uri)
        if found is None and line:
            found = manifest["lines"].get(f"{line[1]}/{line[2]}")
        return found

    def register_template() -> None:
        """Every document of a component line, current or older, for messages a host renders again."""

        async def line(name: str, ref: str) -> str:
            uri = f"ui://app-mcp/c/{name}/{ref}"
            found = find(uri)
            if found is None:
                raise ResourceNotFoundError(f"Unknown resource: {uri}")
            used()
            return found["text"]

        server.resource(COMPONENT_LINE_TEMPLATE, name="app-mcp component line", mime_type=RESOURCE_MIME_TYPE)(line)

    async def read_documents(ctx: Any, call_next: Callable[[Any], Awaitable[Any]]) -> Any:
        # Each older line has its own `_meta` (CSP), but what a template reads carries the template's: set the line's.
        result = await call_next(ctx)
        if ctx.method == "resources/read" and isinstance(result, dict):
            params = ctx.params or {}
            uri = str(params.get("uri", "") if isinstance(params, Mapping) else getattr(params, "uri", ""))
            found = find(uri)
            if found is not None and found.get("_meta"):
                for content in result.get("contents", []):
                    content["_meta"] = found["_meta"]
        return result

    def update(manifest: Manifest) -> SurfaceChange:
        state["current"] = manifest
        if read_documents not in server.middleware:
            server.middleware.append(read_documents)
        if not state["template"]:
            register_template()
            state["template"] = True
        return SurfaceChange(
            tools=_mirror(tools, {t["name"]: t for t in manifest["tools"]}, register_tool, server.remove_tool),
            resources=_mirror(resources, {r["uri"]: r for r in manifest["resources"]}, register_resource, remove_resource),
            prompts=_mirror(prompts, {p["name"]: p for p in manifest["prompts"]}, register_prompt, server.remove_prompt),
        )

    def remove() -> None:
        for name in tools:
            server.remove_tool(name)
        for uri in resources:
            remove_resource(uri)
        for name in prompts:
            server.remove_prompt(name)
        tools.clear()
        resources.clear()
        prompts.clear()
        if state["template"]:
            server._resource_manager._templates.pop(COMPONENT_LINE_TEMPLATE, None)  # pyright: ignore[reportPrivateUsage]
            state["template"] = False
        if read_documents in server.middleware:
            server.middleware.remove(read_documents)
        state["current"] = None

    return ServedManifest(update=update, tools=lambda: list(tools), remove=remove)


__all__ = ["ServedManifest", "SurfaceChange", "serve_manifest", "tool_uses"]
