import { connectAppMcp, mountAppMcp } from "@app-mcp/sdk";
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { McpServer } from "@modelcontextprotocol/server";
import cors from "cors";
import type { Request, Response } from "express";
import { createGithubClient } from "./github.js";
import { registerRoastTools } from "./roast.js";
import { registerCompanyTools } from "./tools.js";

// Not PORT: the registry reads that from the same .env files.
const PORT = Number(process.env.APP_MCP_DEMO_PORT ?? 3001);

// What app-mcp serves: an environment's manifest. By default `app-mcp serve` on this machine; on a
// registry, or a directory published with `app-mcp publish --out`, each environment has its own
// (`app-mcp env list` prints them). No token: the manifest is public, like the views it names.
const manifestUrl = process.env.APP_MCP_MANIFEST_URL ?? "http://localhost:4100/manifest.json";
const appMcp = connectAppMcp({ url: manifestUrl, refreshSeconds: 10 });
console.log(
  `app-mcp: ${manifestUrl}${process.env.APP_MCP_MANIFEST_URL ? "" : " (app-mcp serve; set APP_MCP_MANIFEST_URL for a registry)"}`,
);

// One client for the process, so its cache outlives the per-request servers.
const github = createGithubClient({ token: process.env.GITHUB_TOKEN });

async function createServer(): Promise<McpServer> {
  const server = new McpServer({ name: "app-mcp-demo", version: "0.1.0" });
  registerCompanyTools(server);
  registerRoastTools(server, github);
  await mountAppMcp(server, { appMcp });
  return server;
}

const app = createMcpExpressApp({ host: "0.0.0.0" });
app.use(cors({ exposedHeaders: ["mcp-session-id"] }));

// Stateless: a fresh server per request.
app.all("/mcp", async (req: Request, res: Response) => {
  const server = await createServer();
  const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("MCP error:", error);
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
  }
});

// app-mcp calls this after every publish, theme, instructions or workflow change: app-mcp env set <env> --refresh-url http://<this server>/app-mcp/refresh
app.post("/app-mcp/refresh", (req: Request, res: Response) => {
  const revision: unknown = req.body?.revision;
  void appMcp.refresh(typeof revision === "number" ? revision : undefined);
  res.status(202).json({ revision: appMcp.revision() ?? null });
});

app.listen(PORT, () => console.log(`app-mcp demo MCP server on http://localhost:${PORT}/mcp (app-mcp: ${manifestUrl})`));
