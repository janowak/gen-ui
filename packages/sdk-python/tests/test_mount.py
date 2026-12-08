"""mount_app_mcp / serve_manifest: registering the manifest and running its tools here. Mirrors packages/sdk/src/serve.ts."""

from __future__ import annotations

import re
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

import anyio
import pytest
from mcp import Client
from mcp.server.mcpserver import MCPServer
from mcp.shared.exceptions import MCPError

from app_mcp import AppMcpClient, mount_app_mcp

from .conftest import FIXTURE, ManifestHost, html

pytestmark = pytest.mark.anyio

# "legacy" runs the initialize handshake (2025-11-25); "auto" talks 2026-07-28 to an in-process server.
MODES = ["legacy", "auto"]
THEME = FIXTURE["theme"]
FORM_URI = next(t for t in FIXTURE["tools"] if t["name"] == "render_form")["_meta"]["ui"]["resourceUri"]
NOTES = {"fields": [{"name": "notes", "label": "Notes", "type": "textarea"}]}
CSP = {"ui": {"csp": {"resourceDomains": ["https://assets.app-mcp.example"]}}}


@asynccontextmanager
async def company_server(app_mcp: AppMcpClient, watch: bool = False, mode: str = "legacy", **client: Any) -> AsyncIterator[tuple[Client, Any]]:
    """The company's own server: its data tools plus app-mcp's, as a host sees it."""
    server = MCPServer("acme")

    @server.tool(description="Search customers.")
    def search_customers(query: str | None = None) -> list[str]:
        return []

    handle = mount_app_mcp(server, app_mcp, watch=watch)
    async with Client(server, mode=mode, **client) as c:
        yield c, handle


def text(result: Any) -> str:
    return result.content[0].text


@pytest.mark.parametrize("mode", MODES)
async def test_puts_the_manifests_tools_and_prompts_next_to_the_companys_own(connect: Any, mode: str) -> None:
    async with company_server(connect(), mode=mode) as (client, handle):
        tools = {t.name: t for t in (await client.list_tools()).tools}
        assert set(tools) == {"search_customers", "render_form", "render_chart", "render_rating", "render_view"}
        assert sorted(handle.tools()) == ["render_chart", "render_form", "render_rating", "render_view"]

        # Everything as the manifest has it: JSON Schemas, titles, both MCP Apps keys.
        for spec in FIXTURE["tools"]:
            tool = tools[spec["name"]]
            assert tool.input_schema == spec["inputSchema"]
            assert tool.description == spec["description"]
            assert tool.title == spec["title"]
            assert tool.meta == spec["_meta"]
        assert tools["render_rating"].meta == {"ui": {"resourceUri": "ui://app-mcp/c/rating/2"}, "ui/resourceUri": "ui://app-mcp/c/rating/2"}

        prompts = (await client.list_prompts()).prompts
        assert [(p.name, p.title) for p in prompts] == [("add_item", "Add item")]
        assert [(a.name, a.required) for a in prompts[0].arguments or []] == [("item", False)]
        prompt = await client.get_prompt("add_item", {"item": " a blue mug "})
        assert prompt.messages[0].content.text == "Show a form with the name and submit to create_item.\n\nitem: a blue mug"
        bare = await client.get_prompt("add_item", {})
        assert bare.messages[0].content.text == "Show a form with the name and submit to create_item."


@pytest.mark.parametrize("mode", MODES)
async def test_serves_the_documents_with_their_csp_and_older_lines(connect: Any, mode: str) -> None:
    async with company_server(connect(), mode=mode) as (client, _):
        listed = {r.uri: r for r in (await client.list_resources()).resources}
        assert set(listed) == {r["uri"] for r in FIXTURE["resources"]}
        assert all(r.mime_type == "text/html;profile=mcp-app" for r in listed.values())
        templates = (await client.list_resource_templates()).resource_templates
        assert [t.uri_template for t in templates] == ["ui://app-mcp/c/{name}/{ref}"]

        current = (await client.read_resource("ui://app-mcp/c/rating/2")).contents[0]
        assert (current.text, current.mime_type, current.meta) == (html("rating line 2"), "text/html;profile=mcp-app", CSP)
        form = (await client.read_resource(FORM_URI)).contents[0]
        assert form.text == html("form")
        # An old message still renders: the earlier line comes from the manifest's lines.
        old = (await client.read_resource("ui://app-mcp/c/rating/1")).contents[0]
        assert (old.text, old.mime_type) == (html("rating line 1"), "text/html;profile=mcp-app")
        with pytest.raises(MCPError):
            await client.read_resource("ui://app-mcp/c/rating/9")


@pytest.mark.parametrize("mode", MODES)
async def test_renders_a_form_here_with_view_id_and_theme(host: ManifestHost, connect: Any, mode: str) -> None:
    async with company_server(connect(), mode=mode) as (client, _):
        before = len(host.requests)
        result = await client.call_tool(
            "render_form",
            {
                "title": "New order",
                **NOTES,
                "submit": {"toolName": "create_order"},
            },
        )
        assert not result.is_error
        assert text(result) == (
            'Showing form "New order" (1 field). When the user submits, the form calls create_order '
            "and you receive the submitted values and result in context."
        )
        assert re.fullmatch(r"[0-9a-f-]{36}", result.meta["app-mcp/viewId"])
        assert {k: v for k, v in result.meta.items() if k.startswith("app-mcp/")} == {
            "app-mcp/viewId": result.meta["app-mcp/viewId"],
            "app-mcp/theme": THEME,
        }
        assert result.structured_content == {"appMcp": {"id": result.meta["app-mcp/viewId"]}}
        assert len(host.requests) == before  # nothing leaves the server

        again = await client.call_tool("render_form", {"fields": NOTES["fields"] * 2})
        assert text(again) == "Showing form (2 fields). When the user submits, the values arrive as a message."
        assert again.meta["app-mcp/viewId"] != result.meta["app-mcp/viewId"]


async def test_renders_charts_and_components(connect: Any) -> None:
    async with company_server(connect()) as (client, _):
        chart = await client.call_tool(
            "render_chart", {"type": "bar", "title": "Revenue", "x": "month", "series": [{"path": "revenue"}], "data": {"rows": [{"month": "Jan", "revenue": 1}]}}
        )
        assert text(chart) == 'Showing bar chart "Revenue" with the provided data.'
        sourced = await client.call_tool("render_chart", {"type": "line", "data": {"source": {"toolName": "get_revenue", "params": {"year": 2026}}}})
        assert text(sourced) == "Showing line chart with data from get_revenue."

        rating = await client.call_tool("render_rating", {"question": "How was it?"})
        assert not rating.is_error
        assert text(rating) == "Showing Star rating."
        assert rating.meta["app-mcp/theme"] == THEME


async def test_rejects_invalid_arguments_with_what_to_fix(connect: Any) -> None:
    async with company_server(connect()) as (client, _):
        result = await client.call_tool("render_form", {"fields": []})
        assert result.is_error
        assert text(result) == "Invalid arguments for render_form:\n- fields: [] should be non-empty\nFix them and call render_form again."

        field = await client.call_tool("render_form", {"fields": [{"name": "n", "label": "N", "type": "nope"}]})
        assert text(field).startswith("Invalid arguments for render_form:\n- fields.0.type: 'nope' is not one of ['text', 'textarea', ")
        assert text(field).endswith("\nFix them and call render_form again.")
        select = await client.call_tool("render_form", {"fields": [{"name": "n", "label": "N", "type": "select"}]})
        assert text(select) == "Invalid arguments for render_form:\n- fields.0: 'options' is a required property\nFix them and call render_form again."
        rows = await client.call_tool("render_chart", {"type": "bar", "data": {"rows": "x"}})
        assert text(rows) == "Invalid arguments for render_chart:\n- data.rows: 'x' is not of type 'array'\nFix them and call render_chart again."

        chart = await client.call_tool("render_chart", {"type": "radar", "data": {"rows": []}})
        assert text(chart).startswith("Invalid arguments for render_chart:\n- type: 'radar' is not one of")

        rating = await client.call_tool("render_rating", {})
        assert text(rating) == "Invalid arguments for render_rating:\n- 'question' is a required property\nFix them and call render_rating again."


async def test_shows_a_view_composed_of_parts(connect: Any) -> None:
    async with company_server(connect()) as (client, _):
        result = await client.call_tool(
            "render_view",
            {
                "title": "Order",
                "parts": [
                    {"component": "heading", "props": {"text": "Order #1042"}},
                    {"component": "section", "props": {"title": "Items"}, "children": [{"component": "heading", "props": {"text": "Mug", "level": 2}}]},
                    {"component": "heading", "props": {"text": "Thanks"}},
                ],
            },
        )
        assert not result.is_error
        assert text(result) == 'Showing view "Order" (heading, section).'
        assert result.structured_content == {"appMcp": {"id": result.meta["app-mcp/viewId"]}}


async def test_says_what_is_wrong_with_a_view(connect: Any) -> None:
    async with company_server(connect()) as (client, _):
        result = await client.call_tool(
            "render_view",
            {
                "parts": [
                    {"component": "banner"},
                    {"component": "heading", "props": {"level": 9}},
                    {"component": "heading", "props": {"text": "Hi"}, "children": [{"component": "heading", "props": {"text": "x"}}]},
                    {"component": "section", "children": [{"component": "heading", "props": {}}]},
                ]
            },
        )
        assert result.is_error
        assert text(result) == (
            "The view was not shown:\n"
            '- parts[0]: there is no part "banner". Parts: heading, section.\n'
            "- parts[1] (heading) props: level: 9 is greater than the maximum of 3\n"
            "- parts[1] (heading) props: 'text' is a required property\n"
            "- parts[2] (heading) takes no children.\n"
            "- parts[3].children[0] (heading) props: 'text' is a required property\n"
            "Fix it and call render_view again."
        )

        shape = await client.call_tool("render_view", {"parts": []})
        assert text(shape).startswith("Invalid arguments for render_view:\n- parts: [] should be non-empty")


async def test_without_data_tools_refuses_tool_backed_specs_and_flags_results(host: ManifestHost, connect: Any) -> None:
    host.manifest["dataTools"] = False
    async with company_server(connect()) as (client, _):
        form = await client.call_tool(
            "render_form",
            {
                "fields": [
                    {"name": "customer", "label": "Customer", "type": "resource_select", "source": {"toolName": "search_customers", "labelPath": "name"}},
                    {"name": "notes", "label": "Notes", "type": "textarea"},
                ],
                "submit": {"toolName": "create_order"},
            },
        )
        assert form.is_error
        assert text(form) == (
            'This server has no data tools, so field "customer" (search_customers), submit (create_order) cannot work. '
            "Pass options and data inline, leave out submit, and call render_form again."
        )
        chart = await client.call_tool("render_chart", {"type": "line", "data": {"source": {"toolName": "get_revenue"}}})
        assert text(chart).startswith("This server has no data tools, so data.source (get_revenue) cannot work.")

        ok = await client.call_tool("render_form", NOTES)
        assert not ok.is_error
        assert ok.meta["app-mcp/noDataTools"] is True


async def test_refuses_a_kind_of_run_it_doesnt_know(host: ManifestHost, connect: Any) -> None:
    host.manifest["tools"][2]["run"] = {"kind": "hologram"}
    async with company_server(connect()) as (client, _):
        result = await client.call_tool("render_rating", {"question": "?"})
        assert result.is_error
        assert text(result) == "render_rating has a kind of run this SDK doesn't know. Update app-mcp-sdk."


@pytest.mark.parametrize("mode", MODES)
async def test_resyncs_a_watching_server_and_notifies_the_host(host: ManifestHost, connect: Any, mode: str) -> None:
    app_mcp = connect()
    notifications: list[str] = []

    async def on_message(message: Any) -> None:
        notifications.append(getattr(message, "method", type(message).__name__))

    async with company_server(app_mcp, watch=True, mode=mode, message_handler=on_message) as (client, handle):

        def publish(manifest: dict[str, Any]) -> None:
            manifest["tools"][2]["description"] = "Rate it, with a comment."
            manifest["resources"][2]["text"] = html("rating line 2, rebuilt")
            manifest["tools"] = [t for t in manifest["tools"] if t["name"] != "render_chart"]
            manifest["prompts"] = []

        host.publish(publish)
        await anyio.to_thread.run_sync(app_mcp.refresh)
        tools = {t.name: t for t in (await client.list_tools()).tools}
        assert "render_chart" not in tools
        assert tools["render_rating"].description == "Rate it, with a comment."
        assert sorted(handle.tools()) == ["render_form", "render_rating", "render_view"]
        assert (await client.read_resource("ui://app-mcp/c/rating/2")).contents[0].text == html("rating line 2, rebuilt")
        assert (await client.list_prompts()).prompts == []

        await anyio.sleep(0.05)
        if mode == "legacy":  # 2026-07-28 clients get list changes over subscriptions/listen instead
            assert "notifications/tools/list_changed" in notifications
            assert "notifications/resources/list_changed" in notifications
            assert "notifications/prompts/list_changed" in notifications
        handle.close()


async def test_mounts_nothing_until_the_manifest_is_read(host: ManifestHost, connect: Any) -> None:
    host.down = True
    app_mcp = connect(refresh_seconds=0.05)
    async with company_server(app_mcp, watch=True) as (client, handle):
        assert [t.name for t in (await client.list_tools()).tools] == ["search_customers"]
        assert handle.tools() == []
        host.down = False
        with anyio.fail_after(2):
            while "render_form" not in handle.tools():
                await anyio.sleep(0.01)
        assert "render_form" in [t.name for t in (await client.list_tools()).tools]
        handle.close()


async def test_a_used_tool_checks_an_old_copy_in_the_background(host: ManifestHost, connect: Any) -> None:
    app_mcp = connect(refresh_seconds=0.05)
    async with company_server(app_mcp, watch=True) as (client, handle):
        host.publish(lambda m: m["tools"][2].update(description="Rate it."))
        await anyio.sleep(0.08)
        # Answered from the copy at once; the check runs after it.
        await client.call_tool("render_form", NOTES)
        with anyio.fail_after(2):
            while next(t for t in (await client.list_tools()).tools if t.name == "render_rating").description != "Rate it.":
                await anyio.sleep(0.01)
        assert app_mcp.revision() == 8
        handle.close()
