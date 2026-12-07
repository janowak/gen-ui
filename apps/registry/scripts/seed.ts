// A dev registry's starting data, for `pnpm dev:setup` in a worktree: the workspace, an admin token (the CLI),
// a server token (the demo), a password user who manages it, and examples/rating, examples/wrapped and examples/roast-my-github with their
// workflows in prod, plus the parts in examples/parts for render_view.
// Safe to re-run: tokens from the environment that still work are kept, and publishing the same bundle again
// is a no-op. Prints the values for .env.worktree as JSON on stdout; everything else goes to stderr.
import { DEFAULT_ENVIRONMENT } from "@app-mcp/format";
import { readComponentDir, readWorkflowDir } from "@app-mcp/runtime/local";
import { loadAssets } from "../src/assets-node.js";
import { authConfigFromEnv, createAuth } from "../src/auth.js";
import { openDatabase } from "../src/db-node.js";
import { directoryFiles } from "../src/files-node.js";
import { fileAssetStore } from "../src/static-assets-node.js";
import { Store, type Scope } from "../src/store.js";
import { hostViews } from "../src/views.js";

const env = process.env;
const DATABASE = env.APP_MCP_DB ?? "app-mcp-registry.sqlite";
const db = openDatabase(DATABASE);
const config = { ...authConfigFromEnv(env), password: true };
// The same files and public assets the registry (src/main.ts) reads.
const hosting = {
  baseURL: env.APP_MCP_ASSET_URL ?? `${config.baseURL}/assets/`,
  store: fileAssetStore(env.APP_MCP_ASSET_DIR ?? `${DATABASE}.assets`),
};
// Parts load the view runtime from the same assets, as in src/main.ts.
const { viewRuntime } = await hostViews(await loadAssets(), hosting);
const store = new Store(db, directoryFiles(env.APP_MCP_FILES_DIR ?? `${DATABASE}.files`), { hosting, viewRuntime });

const first = await db.get<{ id: string }>("SELECT id FROM workspaces ORDER BY created_at LIMIT 1");
const workspace = first?.id ?? (await store.createWorkspace(env.APP_MCP_WORKSPACE ?? "default"));

async function token(scope: Scope, existing: string | undefined): Promise<string> {
  const info = existing ? await store.resolveToken(existing) : undefined;
  return info?.workspaceId === workspace && info.scope === scope ? existing! : store.createToken(workspace, scope, `dev-setup ${scope}`);
}

const email = env.APP_MCP_DEV_EMAIL ?? "dev@app-mcp.test";
const password = env.APP_MCP_DEV_PASSWORD ?? "";
if (password.length < 8) throw new Error("APP_MCP_DEV_PASSWORD must be at least 8 characters");
const user = await db.get<{ id: string }>('SELECT id FROM "user" WHERE email = ?', email.toLowerCase());
const auth = createAuth(db, store, config, fetch);
const userId = user?.id ?? (await auth.api.signUpEmail({ body: { email, password, name: email } })).user.id;
await store.addMember(workspace, userId, "admin");

const served: string[] = [];
let workflowCount = 0;
const PARTS = ["header", "columns", "stat", "accordion", "key_values"].map((name) => `parts/${name}`);
for (const name of ["rating", "wrapped", "roast-my-github", ...PARTS]) {
  const example = new URL(`../../../examples/${name}/`, import.meta.url).pathname;
  const { manifest, html, part } = await readComponentDir(example);
  const published = await store.publish(workspace, manifest, html, DEFAULT_ENVIRONMENT, { part });
  served.push(`${manifest.name}@${published.version}`);
  const workflows = await readWorkflowDir(example);
  for (const { workflow } of workflows) await store.saveWorkflow(workspace, DEFAULT_ENVIRONMENT, workflow);
  workflowCount += workflows.length;
}

console.error(
  `Seeded workspace ${workspace}: ${email} manages it; ${DEFAULT_ENVIRONMENT} serves ${served.join(", ")} and ${workflowCount} workflows.`,
);
console.log(
  JSON.stringify({
    APP_MCP_TOKEN: await token("admin", env.APP_MCP_TOKEN),
    APP_MCP_MCP_URL: `${config.baseURL}/w/${(await store.workspace(workspace))!.slug}/mcp`,
    APP_MCP_MCP_TOKEN: await token("server", env.APP_MCP_MCP_TOKEN),
  }),
);
