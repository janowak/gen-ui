# @app-mcp/sdk

Put app-mcp's forms, charts, your components and workflows on your own MCP server, next to your tools. The SDK reads an environment's manifest (one public JSON file, published by the `app-mcp` CLI to your own hosting or to a registry) and runs the tools in your process. Views call your tools through the host, so your data never goes through app-mcp, and nothing calls app-mcp at runtime.

```ts
import { connectAppMcp, mountAppMcp } from "@app-mcp/sdk";

const appMcp = connectAppMcp({ url: process.env.APP_MCP_MANIFEST_URL });
await mountAppMcp(server, { appMcp, watch: true });
```

`APP_MCP_MANIFEST_URL` is the environment's manifest: `app-mcp env list` prints it, and `app-mcp serve` serves one at `http://localhost:4100/manifest.json`. It needs no token. Pass `appMcp.instructions()` to your server's instructions, and mount `refreshHandler(appMcp)` to pick up changes at once instead of within a minute.

The manifest format: [MANIFEST.md](https://github.com/janowak/gen-ui/blob/master/packages/format/MANIFEST.md). See [app-mcp.com](https://app-mcp.com).
