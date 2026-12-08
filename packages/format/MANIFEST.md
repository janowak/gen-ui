# app-mcp catalog format

What app-mcp publishes is plain files on static hosting. A server never talks to app-mcp: it reads one **environment manifest** and serves it. This document is the contract between the publishers (the registry, `app-mcp publish --out`, `app-mcp serve`) and the SDKs (`@app-mcp/sdk`, `app-mcp-sdk` for Python). TypeScript types: [`src/manifest.ts`](src/manifest.ts).

## Files

All paths are relative to the hosting's base URL (`APP_MCP_ASSET_URL` on a registry, `--base-url` with `--out`).

| Path | What | Cache |
|---|---|---|
| `e/<workspace id>/<environment>.json` | The environment manifest | `no-cache`, with an `ETag`: revalidate every time |
| `<sha256>.js`, `<sha256>.css` | A bundle's scripts and styles, named by their full SHA-256 | Immutable, one year |
| `p/<workspace id>/<environment>/<component>/<line>.js` | A line's pointer: writes the line's current HTML shell into the view | 60 seconds |
| `v/<hash>/<name>.js` | The `render_view` runtime and the modules parts share | Immutable, one year |

Everything is served with `Access-Control-Allow-Origin: *` (views load scripts from the hosting inside the host's sandbox) and is public: never put secrets or user data in a component.

The publisher's own state (the version log of each component, each environment's catalog) is kept in separate files that are not served; see the README's "Registry files".

## Environment manifest

```jsonc
{
  "format": 1,
  "environment": "prod",
  "revision": 42,                    // +1 on every change to the environment
  "instructions": "…",               // optional: for the server's own instructions
  "theme": { "primary": "#0f766e" }, // or null
  "dataTools": true,                 // false only from `app-mcp serve`'s own /mcp
  "tools": [ /* ManifestTool */ ],
  "resources": [ /* ManifestResource */ ],
  "lines": { "rating/1": { /* ManifestResource */ } },
  "prompts": [ /* ManifestPrompt */ ]
}
```

A reader refuses any other `format` and tells the user to update the SDK. Fields may be added within format 1; readers ignore what they don't know.

### Tools

```jsonc
{
  "name": "render_rating",            // outside prod: render_rating_<environment>
  "title": "Star rating",
  "description": "…",                 // what the model reads
  "inputSchema": { "type": "object", … },   // JSON Schema (draft 2020-12)
  "_meta": { "ui": { "resourceUri": "ui://app-mcp/c/rating/2" }, "ui/resourceUri": "ui://app-mcp/c/rating/2" },
  "run": { "kind": "component", "title": "Star rating" }
}
```

Register each tool as is (name, title, description, input schema, `_meta`). `run` says how a call is answered on the server:

| `run.kind` | Checks before rendering | Result text |
|---|---|---|
| `form` | The arguments are a form spec (`FormSpec`). Without data tools: no field source or submit tool may name a tool | What the form shows and what happens on submit |
| `chart` | A chart spec (`ChartSpec`). Without data tools: no data source tool | What the chart shows |
| `component` | The input schema | `Showing <title>.` |
| `view` | A view spec (`ViewSpec`), then every part: it is one of `run.parts`, its props match that part's `props` schema, and only parts with `children: true` hold children | What the page shows |

A call that fails a check returns `isError: true` with one problem per line, so the model can fix the call:

```
Invalid arguments for render_form:
- fields.0.name: Required
Fix them and call render_form again.
```

(`The view was not shown:` … `Fix it and call render_view again.` for a view.) A `run.kind` the SDK doesn't know returns an error telling the user to update the SDK.

A call that passes returns the render result the view reads:

```jsonc
{
  "content": [{ "type": "text", "text": "…" }],
  "structuredContent": { "appMcp": { "id": "<uuid>" } },  // the view's id, one per call
  "_meta": {
    "app-mcp/viewId": "<uuid>",          // the same id
    "app-mcp/theme": { … },             // when the manifest has a theme
    "app-mcp/noDataTools": true          // when dataTools is false
  }
}
```

### Resources

```jsonc
{ "uri": "ui://app-mcp/c/rating/2", "name": "rating", "text": "<!doctype html>…", "_meta": { "ui": { "csp": { … } } } }
```

Serve each with MIME type `text/html;profile=mcp-app`. A component line's document is a loader that loads the line's pointer, so a host's cached copy is never stale.

`lines` holds the documents of component lines no current tool renders into, keyed `<name>/<ref>`. Serve them through the resource template `ui://app-mcp/c/{name}/{ref}`, so messages rendered on an older line keep loading it.

### Prompts

```jsonc
{
  "name": "create_order",
  "title": "New order",
  "description": "…",
  "arguments": [{ "name": "customer", "description": "…", "required": false }],
  "instructions": "1. Look the customer up…"
}
```

A workflow with params. Its message is the instructions, then a blank line and one `name: value` line per argument the user gave (`promptMessage`).

## Refresh

A server reads the manifest at start and revalidates it with `If-None-Match` when its copy is older than its refresh interval (60 seconds by default). A registry can also POST `{ "environment": "prod", "revision": 43 }` to the server's refresh URL after a change; the server then reads the manifest unless it already has that revision.

## Related formats

`render_view`'s page is a tree of catalog parts, `{ "component": "stat", "props": { … }, "children": [ … ] }`, checked against each part's props schema: the same shape as other declarative, catalog-based UI formats for agents, such as json-render and A2UI. The difference is where it runs. There the client renders a JSON tree with its own component implementations; here each part ships its own code (a module on static hosting) and renders inside an MCP Apps view, so any MCP Apps host shows it without knowing the catalog. A part's props are JSON Schema, so exporting `run.parts` of a manifest as another format's catalog, or importing one as parts, is a mapping of names and schemas; nobody has built that adapter yet.
