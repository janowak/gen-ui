"""The parts of `@app-mcp/format` the SDK needs: the environment manifest and the view contract.

A port of `packages/format/src/manifest.ts`, `meta.ts` and `checkView` in `view.ts`. The manifest is
plain JSON, so it stays a dict here; see manifest.ts for its shape.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from typing import Any

MANIFEST_FORMAT = 1
"""The manifest format this SDK reads. A manifest with another `format` is refused."""

COMPONENT_LINE_TEMPLATE = "ui://app-mcp/c/{name}/{ref}"
"""The `ui://` template older component lines are read through."""

RESOURCE_MIME_TYPE = "text/html;profile=mcp-app"

NO_DATA_TOOLS_META_KEY = "app-mcp/noDataTools"
"""Set where the server has no data tools: the view renders without calling tools."""

THEME_META_KEY = "app-mcp/theme"
"""The current workspace theme."""

VIEW_ID_META_KEY = "app-mcp/viewId"
"""Stable id of one render."""

VIEW_CONTENT_KEY = "appMcp"
"""Key in a render result's `structuredContent` holding `{"id": ...}`, the same id as `VIEW_ID_META_KEY`."""

Manifest = dict[str, Any]
"""An `EnvironmentManifest` (packages/format/src/manifest.ts), as parsed from its JSON."""


def is_manifest(value: Any) -> bool:
    """Whether `value` is an environment manifest in the format this SDK reads."""
    return (
        isinstance(value, dict)
        and value.get("format") == MANIFEST_FORMAT
        and isinstance(value.get("revision"), int)
        and not isinstance(value.get("revision"), bool)
        and isinstance(value.get("tools"), list)
        and isinstance(value.get("resources"), list)
        and isinstance(value.get("prompts"), list)
        and isinstance(value.get("lines"), dict)
    )


def prompt_message(prompt: Mapping[str, Any], args: Mapping[str, str | None]) -> str:
    """The message a workflow prompt sends: its instructions, then each argument the user gave."""
    given = []
    for argument in prompt.get("arguments", []):
        value = args.get(argument["name"])
        if isinstance(value, str) and value.strip():
            given.append(f"{argument['name']}: {value.strip()}")
    instructions = str(prompt.get("instructions", "")).strip()
    return f"{instructions}\n\n" + "\n".join(given) if given else instructions


def check_view(
    spec: Mapping[str, Any],
    parts: list[Mapping[str, Any]],
    check_props: Callable[[Mapping[str, Any], dict[str, Any]], list[str]],
) -> list[str]:
    """What is wrong with a view, one readable line each, for the model to fix: unknown parts, children
    where none are taken, and whatever `check_props` reports for a part's props."""
    by_name = {part["name"]: part for part in parts}
    problems: list[str] = []

    def visit(nodes: list[Any], path: str) -> None:
        for index, item in enumerate(nodes):
            where = f"{path}[{index}]"
            part = by_name.get(item.get("component"))
            if part is None:
                problems.append(f'{where}: there is no part "{item.get("component")}". Parts: {", ".join(by_name)}.')
                continue
            for problem in check_props(part, item.get("props") or {}):
                problems.append(f"{where} ({part['name']}) props: {problem}")
            children = item.get("children")
            if children and not part.get("children"):
                problems.append(f"{where} ({part['name']}) takes no children.")
            elif children is not None:
                visit(children, f"{where}.children")

    visit(list(spec.get("parts", [])), "parts")
    return problems
