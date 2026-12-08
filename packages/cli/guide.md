# Setting up app-mcp: a guide for AI coding agents

You are setting app-mcp up for the person you work with. app-mcp puts interactive views (forms, charts and the company's own components) into AI chats such as Claude and ChatGPT, through the company's own MCP server. This guide matches the `app-mcp` CLI that printed it. Run every command as `npx @app-mcp/cli <command>`, or `npx app-mcp <command>` in a project that has `@app-mcp/cli` installed.

Work through the steps in order. Stop and ask the person only where a step says so.

## What you are building

- **The company's MCP server** is what its customers add to their chat. It keeps its own tools and data. `@app-mcp/sdk` adds app-mcp's tools to it: `render_form`, `render_chart`, one `render_<name>` per published component, and `render_view` once parts are published. The tools run on that server; app-mcp never sees the company's data.
- **A component** is a small web view (TypeScript, any framework) with typed props. The model calls `render_<name>` with those props and the view appears in the chat.
- **A part** is a component the model places in a page next to other parts (a header, a stat, an accordion). `render_view` composes them into one view. Make a component a part with `surfaces: ["part"]` and a `src/part.ts`; see the `@app-mcp/kit` README.
- **A workflow** is a playbook in plain words that tells the model when and how to use the tools and components.
- **An environment** (`prod` always exists) is one set of published components, theme, instructions and workflows. Each has a **manifest**: one public JSON file that the SDK reads. A server serves one environment.
- **Where you publish** is either a directory the company hosts itself (any static host: S3, R2, GitHub Pages, its own CDN), with no account, or an app-mcp registry, which hosts the files and adds sign-in, members and CI tokens.

## 1. Pick where to publish

If the project already publishes (look for `APP_MCP_OUT`, `APP_MCP_URL` or an `app-mcp.json` next to a `public/` directory), keep that. Otherwise ask the person one question: "Should the views be hosted on your own static hosting, or on an app-mcp registry?" When they don't mind, use their own hosting: it needs no account.

**Their own hosting.** Pick a directory to keep between publishes (it holds the version history; commit it or keep it as a CI artifact) and the public URL its `public/` will be served at. Every command then takes `--out <dir>`, and the first one also `--base-url <url>`:

```bash
npx @app-mcp/cli env list --out app-mcp --base-url https://cdn.example.com/app-mcp/
```

After each publish, upload `<dir>/public` to that URL (the CLI reminds you). Set `APP_MCP_OUT=<dir>` to skip `--out`. The files must be served with CORS open (`Access-Control-Allow-Origin: *`); most static hosts do this for public buckets or can be told to.

**A registry.** Check first:

```bash
npx @app-mcp/cli whoami
```

If it says you are not signed in, run `npx @app-mcp/cli login`. It opens the browser and waits up to five minutes. Tell the person: "Click Allow in the browser tab that just opened." They may need to sign in or create an account there first. Never ask them to paste a token into the chat. If the browser can't open (a remote machine), give them the URL the command prints. If `whoami` lists several workspaces and none is picked, ask which one and run `npx @app-mcp/cli use <workspace>`. A self-hosted registry is selected with `APP_MCP_URL`. In CI, set `APP_MCP_TOKEN` to a publish token (`npx @app-mcp/cli token publish ci`, by an admin).

## 2. Create a component

Ask what the component should show if the person hasn't said. Name it in lowercase with underscores (`order_status`). Put it in its own directory, which must be empty or missing:

```bash
npx @app-mcp/cli init components/order_status
```

```bash
cd components/order_status && npm install
```

Then read `AGENTS.md` in that directory: it explains the files, the render context and how to check your work. In short, `src/component.ts` is what the model sees (name, description, props as a Zod schema, and the `tools` it calls), and `src/main.ts` renders it.

Write the `description` and each prop's `.describe()` for the model: say when to use the component and what each prop means. That text is the tool definition.

Check it before publishing:

```bash
npm run build
```

The build type-checks, validates the component and writes `dist/`. Fix every error. You can't see the view yourself, so tell the person they can look at it with `npm run dev`, which opens a local host with a props form, a theme and mock tools.

## 3. Publish

```bash
npm run app-mcp:publish
```

This builds and publishes to `prod` (add `--out <dir>` if you set no `APP_MCP_OUT` for their own hosting). Versions are numbered for you. Publish to another environment with `--env <name>` after `npx @app-mcp/cli env add <name>`. `npx @app-mcp/cli list` shows what each environment serves, and `npx @app-mcp/cli env list` each environment's manifest URL.

## 4. Mount it on the company's MCP server

If the company has no MCP server yet, ask the person whether to make one. A minimal one is a few lines with `@modelcontextprotocol/server` (TypeScript, 2.3+) or `mcp` (Python, 2.3+); the app-mcp repository's `apps/demo` is a complete example. Until it exists, `npx @app-mcp/cli serve` in a component directory runs a local MCP at `http://localhost:4100/mcp` to try the components in a chat.

Put the environment's manifest URL (from `env list`) in the server's config as `APP_MCP_MANIFEST_URL`. It is public: no secret.

TypeScript (`npm install @app-mcp/sdk`):

```ts
import { connectAppMcp, mountAppMcp } from "@app-mcp/sdk";

// Once per process: reads the manifest, then checks it for changes every 60 seconds.
const appMcp = connectAppMcp({ url: process.env.APP_MCP_MANIFEST_URL });

// Per server instance, next to the server's own tools.
await mountAppMcp(server, { appMcp, watch: true });
```

Python (`pip install app-mcp-sdk`):

```python
from app_mcp import connect_app_mcp, mount_app_mcp

app_mcp = connect_app_mcp(url=os.environ["APP_MCP_MANIFEST_URL"])
mount_app_mcp(server, app_mcp)
```

Views call the server's own tools by name. A tool a form submits to returns `{ ok: true, message? }` or `{ ok: false, fieldErrors?, formError? }` in its structured content. A component lists the tools it calls in `tools: [...]` in `src/component.ts`.

For changes to show at once instead of within a minute, expose `refreshHandler(appMcp)` from `@app-mcp/sdk` at a URL and, on a registry, set it with `npx @app-mcp/cli env set prod --refresh-url <url>`.

## 5. Tell the model how to use it (optional, usually worth it)

**Instructions** say what the server helps with, in a few sentences (up to 4000 characters):

```bash
npx @app-mcp/cli instructions instructions.md
```

**Workflows** are playbooks. Put `<name>.workflow.md` in the component directory or its `workflows/`; `publish` sends them with the component:

```md
---
title: Order status
description: The user asks where an order is.
---
1. Find the order with search_orders.
2. Show it with render_order_status.
```

Without `params` a workflow is part of the instructions the model always has; keep those short, since instructions and such workflows share a 50000 character limit. With `params` it becomes a slash command the user starts:

```md
params:
  - name: order
    description: Order number, if you know it
```

## 6. Hand over

Finish by telling the person, in a few lines:

1. What you created and published (component names, environment, and where: their directory and URL, or the registry workspace).
2. For their own hosting: that `<dir>/public` must be uploaded after every publish, and `<dir>` kept.
3. The server change, and how to try it: in Claude, Settings → Connectors → Add custom connector with the server's address, then ask for the component in a chat. Custom connectors need a paid Claude plan or ChatGPT's developer mode.
4. Anything you could not check, such as how the view looks.

## Reference

- `npx @app-mcp/cli --help` lists every command. `--json` on `whoami`, `list`, `env list` and `publish` prints machine-readable output.
- Theme: a JSON file set with `npx @app-mcp/cli theme theme.json`. Components get it as CSS variables (`--app-mcp-primary`, `--app-mcp-accent`, `--app-mcp-radius`).
- An environment serves exactly what was last published to it. To go back, publish the older version again: `npx @app-mcp/cli publish <name>@<version>`.
- On a registry, admins manage people with `npx @app-mcp/cli members` and CI tokens with `npx @app-mcp/cli token`. `npx @app-mcp/cli logout` signs out and revokes the token.
