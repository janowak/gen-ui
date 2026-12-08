# @app-mcp/cli

The `app-mcp` command: start a component, try it locally, and publish it, to a directory you host anywhere or to an app-mcp registry.

```bash
npx @app-mcp/cli init my_poll      # a new component, ready to run
cd my_poll && npm install
npm run dev                      # props form, theme and mock tools in a local host
npx app-mcp serve                  # a local MCP with it: http://localhost:4100/mcp
npx app-mcp publish --out ../app-mcp --base-url https://cdn.example.com/app-mcp/   # then upload ../app-mcp/public
```

**With an AI coding agent:** ask it to run `npx @app-mcp/cli guide` and follow it. The guide covers where to publish, components, mounting them on your MCP server with `@app-mcp/sdk`, and workflows.

On a registry, `login` keeps a token for you in `~/.config/app-mcp` (sign in through the browser; nothing to copy); `whoami` shows the workspace and `logout` revokes the token. In CI, set `APP_MCP_TOKEN` to a publish token (`app-mcp token publish ci`). `APP_MCP_URL` points at a self-hosted registry (default `https://api.app-mcp.com`). `app-mcp --help` lists every command.

See [app-mcp.com](https://app-mcp.com).
