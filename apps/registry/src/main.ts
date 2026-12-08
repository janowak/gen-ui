import { directoryFiles, fileAssetStore } from "@app-mcp/runtime/publish/node";
import { serve } from "@hono/node-server";
import { enableAccounts } from "./accounts.js";
import { createRegistryApp, HOSTED_QUOTAS } from "./app.js";
import { loadAssets } from "./assets-node.js";
import { authConfigFromEnv } from "./auth.js";
import { openDatabase } from "./db-node.js";

// The registry on Node: local development and the Docker image (self-hosting). worker.ts runs it on Cloudflare.
const PORT = Number(process.env.PORT ?? 4000);
const DATABASE = process.env.APP_MCP_DB ?? "app-mcp-registry.sqlite";
const FILES = process.env.APP_MCP_FILES_DIR ?? `${DATABASE}.files`;

const db = openDatabase(DATABASE);
const config = authConfigFromEnv(process.env);
const staticHosting = {
  baseURL: process.env.APP_MCP_ASSET_URL ?? `${config.baseURL}/assets/`,
  store: fileAssetStore(process.env.APP_MCP_ASSET_DIR ?? `${DATABASE}.assets`),
};
const assets = await loadAssets(staticHosting);
const { app, store } = createRegistryApp(db, {
  assets,
  staticHosting,
  files: directoryFiles(FILES),
  allowPrivateWebhooks: process.env.APP_MCP_ALLOW_PRIVATE_WEBHOOKS === "1",
  baseURL: config.baseURL,
  // Self-hosted: no caps. APP_MCP_MODE=hosted (local development of the cloud) gets the cloud's.
  quotas: config.mode === "hosted" ? HOSTED_QUOTAS : undefined,
});

const backfilled = await store.writeMissingManifests();
if (backfilled) console.log(`Wrote ${backfilled} missing environment manifest(s).`);

// Self-host bootstrap: first start creates the workspace and prints an admin token once.
// Hosted mode has none: everyone gets a personal workspace at first sign-in.
if (config.mode === "self-hosted" && (await store.countWorkspaces()) === 0) {
  const workspace = await store.createWorkspace(process.env.APP_MCP_WORKSPACE ?? "default");
  const token = await store.createToken(workspace, "admin", "bootstrap");
  console.log(
    `Created workspace. Admin token (shown once, store it now):\n  ${token}\n` +
      `Manifest for @app-mcp/sdk (prod; app-mcp env list shows the others):\n  ${store.manifestURL(workspace, "prod")}\n`,
  );
}

enableAccounts(app, db, store, config, assets);

serve({ fetch: app.fetch, port: PORT }, () =>
  console.log(`app-mcp registry on ${config.baseURL} (db: ${DATABASE}, files: ${FILES}, assets: ${staticHosting.baseURL})`),
);
