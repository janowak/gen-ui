import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { hostBuiltIns, type HostedBuiltIns, type StaticAssetStore, type StaticHosting } from "@app-mcp/runtime/publish";
import { loadBuiltInFiles } from "@app-mcp/runtime/publish/node";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll } from "vitest";
import { enableAccounts } from "./accounts.js";
import { createRegistryApp, type RegistryAppOptions, type Store } from "./app.js";
import type { AuthConfig } from "./auth.js";
import { d1Database, type D1Binding } from "./db-d1.js";
import type { Database } from "./db.js";
import { openDatabase } from "./db-node.js";
import type { Assets } from "./views.js";

/** Tests run on node:sqlite, or on a local D1 (Miniflare) with APP_MCP_TEST_DB=d1. `pnpm test` runs both. */
export const onD1 = process.env.APP_MCP_TEST_DB === "d1";

const MIGRATIONS = new URL("../migrations/", import.meta.url);

/** The migration files as single statements, the way D1's prepare takes them. */
function migrationStatements(): string[] {
  return readdirSync(MIGRATIONS)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .flatMap((file) =>
      readFileSync(new URL(file, MIGRATIONS), "utf8")
        .replace(/^\s*--.*$/gm, "")
        .split(";")
        .map((sql) => sql.trim())
        .filter(Boolean),
    );
}

/** A new, empty database with the current schema. */
export async function testDatabase(): Promise<Database> {
  if (!onD1) return openDatabase(":memory:");
  const miniflare = new Miniflare(convertV4MiniflareOptions({ modules: true, script: "export default {}", d1Databases: ["DB"] }));
  afterAll(() => miniflare.dispose());
  const d1 = (await miniflare.getD1Database("DB")) as unknown as D1Binding;
  await d1.batch(migrationStatements().map((sql) => d1.prepare(sql)));
  return d1Database(d1);
}

/** Static assets in memory, with the map behind them for tests to look into. */
export function memoryAssetStore(): StaticAssetStore & { objects: Map<string, { body: Uint8Array; contentType: string }> } {
  const objects = new Map<string, { body: Uint8Array; contentType: string }>();
  return {
    objects,
    async put(key, body, contentType) {
      objects.set(key, { body, contentType });
    },
    async get(key) {
      return objects.get(key);
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

export type TestHosting = StaticHosting & { store: ReturnType<typeof memoryAssetStore> };

/** Static hosting in memory, served by the registry itself at `baseURL` (default http://localhost/assets/). */
export function testHosting(baseURL = "http://localhost/assets/"): TestHosting {
  return { baseURL, store: memoryAssetStore() };
}

/** The built-in views and render_view runtime, read once and hosted again for each hosting. */
let builtInFiles: ReturnType<typeof loadBuiltInFiles> | undefined;
export async function testBuiltIns(hosting: StaticHosting): Promise<HostedBuiltIns> {
  builtInFiles ??= loadBuiltInFiles();
  return hostBuiltIns(hosting, await builtInFiles);
}

/** Pages are only served, never parsed, in tests: stand-ins keep tests independent of `build:web`. */
export const TEST_PAGES: Assets["pages"] = {
  "sign-in": "<!doctype html><title>sign in</title>",
  cli: "<!doctype html><title>cli</title>",
};

/** A registry on a fresh database with static hosting it serves itself (in memory unless `hosting` is given). */
export async function testRegistry<H extends StaticHosting = TestHosting>(
  options: Partial<Omit<RegistryAppOptions, "assets" | "staticHosting">> & { hosting?: H } = {},
) {
  const { hosting = testHosting() as StaticHosting as H, ...rest } = options;
  const db = await testDatabase();
  const assets: Assets = { builtIns: await testBuiltIns(hosting), pages: TEST_PAGES };
  return { db, hosting, assets, ...createRegistryApp(db, { assets, staticHosting: hosting, ...rest }) };
}

/** A signed-in person as better-auth would keep them, without going through sign-in. */
export async function testUser(db: Database, id: string, email: string, emailVerified = true) {
  const at = new Date().toISOString();
  await db.run(
    'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)',
    id,
    id,
    email,
    emailVerified ? 1 : 0,
    at,
    at,
  );
  return { id, email, emailVerified, name: id };
}

/** A registry with accounts on a real port (better-auth checks the origin), password sign-in on. */
export async function testAccounts(config: Partial<AuthConfig> = {}, options: Parameters<typeof testRegistry>[0] = {}) {
  const registry = await testRegistry(options);
  const server = serve({ fetch: (request) => registry.app.fetch(request), port: 0 });
  await new Promise((resolve) => server.once("listening", resolve));
  afterAll(() => server.close());
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const auth = enableAccounts(
    registry.app,
    registry.db,
    registry.store,
    {
      baseURL: base,
      secret: "test-secret-test-secret-test-secret",
      mode: "self-hosted",
      adminEmails: [],
      allowedEmails: [],
      password: true,
      ...config,
    },
    registry.assets,
  );
  return { ...registry, base, auth };
}

/** Signs a person up with a password and returns their session cookie. */
export async function signUp(base: string, email: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ email, password: "correct-horse-battery", name: email.split("@")[0] }),
  });
  if (res.status !== 200) throw new Error(`Sign-up failed: ${res.status} ${await res.text()}`);
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

/** What `app-mcp login` sends /cli/approve, and the verifier it keeps. */
export function cliRequest(port = 51234) {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    body: {
      port,
      state: randomBytes(16).toString("base64url"),
      challenge: createHash("sha256").update(verifier).digest("base64url"),
      device: "test-laptop",
    },
  };
}

/** `app-mcp login` end to end for a signed-in person: Allow in the browser, then the CLI trades the code. */
export async function cliLogin(base: string, cookie: string) {
  const { verifier, body } = cliRequest();
  const approved = await fetch(`${base}/cli/approve`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base, cookie },
    body: JSON.stringify(body),
  });
  if (approved.status !== 200) throw new Error(`Approve failed: ${approved.status} ${await approved.text()}`);
  const code = new URL(((await approved.json()) as { url: string }).url).searchParams.get("code");
  const traded = await fetch(`${base}/cli/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, verifier }),
  });
  return (await traded.json()) as { token: string; email: string; workspaces: { id: string; name: string; slug: string; role: string }[] };
}

/** The token `app-mcp login` would get for the person. */
export async function testPersonToken(store: Store, userId: string): Promise<string> {
  return store.revealPersonToken(await store.addPersonToken(userId, "CLI on test"));
}
