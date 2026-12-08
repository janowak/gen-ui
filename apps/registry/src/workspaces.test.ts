import { beforeAll, describe, expect, it } from "vitest";
import type { Database, Store } from "./app.js";
import { cliLogin, signUp, testAccounts } from "./testing.js";

// One login, several workspaces, on a hosted registry: the CLI's token is for the person, and each
// request names its workspace by id, address (slug) or name.

let base: string;
let db: Database;
let store: Store;
let cookie: string;
let personal: string;
let demo: string;
let token: string;

const as = (workspace?: string, bearer = token) => ({
  authorization: `Bearer ${bearer}`,
  ...(workspace ? { "x-app-mcp-workspace": workspace } : {}),
});
/** The id better-auth gave the person who signed up with this email. */
const userId = async (email: string) => (await db.get<{ id: string }>('SELECT id FROM "user" WHERE email = ?', email))!.id;
const hosted = { mode: "hosted" as const, adminEmails: [] };
const whoami = async (workspace?: string) =>
  (await (await fetch(`${base}/v1/whoami`, { headers: as(workspace) })).json()) as Record<string, unknown>;

beforeAll(async () => {
  ({ base, db, store } = await testAccounts({ mode: "hosted" }));
  cookie = await signUp(base, "ann@acme.test");
});

describe("several workspaces per login", () => {
  it("gives a person a workspace of their own at the first sign-in, addressed as them", async () => {
    expect(await (await fetch(`${base}/cli/workspace`, { headers: { cookie } })).json()).toEqual({ email: "ann@acme.test" });
    const workspaces = await store.listWorkspaces(await userId("ann@acme.test"));
    expect(workspaces).toEqual([{ id: expect.any(String), name: "ann's workspace", slug: "ann", role: "admin", active: true }]);
    personal = workspaces[0]!.id;
  });

  it("signs the CLI in as the person, with every workspace they're in", async () => {
    const ann = { id: await userId("ann@acme.test"), email: "ann@acme.test", emailVerified: false };
    demo = (await store.createOwnWorkspace(ann, "demo", hosted)).workspaceId;
    const traded = await cliLogin(base, cookie);
    token = traded.token;
    expect(traded.email).toBe("ann@acme.test");
    // The one made last first: the CLI's default until `app-mcp use`.
    expect(traded.workspaces).toEqual([
      { id: demo, name: "demo", slug: "demo", role: "admin" },
      { id: personal, name: "ann's workspace", slug: "ann", role: "admin" },
    ]);
  });

  it("answers whoami with the workspaces when none is named, and the named one's manifest otherwise", async () => {
    const unnamed = await whoami();
    expect(unnamed).toMatchObject({ person: { email: "ann@acme.test" }, workspaces: [{ id: demo }, { id: personal }] });
    expect(unnamed).not.toHaveProperty("workspace");
    expect(unnamed).not.toHaveProperty("manifestUrl");
    expect(await whoami(demo)).toMatchObject({
      workspace: { id: demo, name: "demo", slug: "demo" },
      scope: "admin",
      manifestUrl: store.manifestURL(demo, "prod"),
    });
    expect((await whoami(personal)).manifestUrl).toBe(store.manifestURL(personal, "prod"));
    // By address (slug) or name too.
    expect(await whoami("demo")).toMatchObject({ workspace: { id: demo } });
    expect(await whoami("Demo")).toMatchObject({ workspace: { id: demo } });
    expect(await whoami("ann")).toMatchObject({ workspace: { id: personal } });
    expect(await (await fetch(`${base}/v1/workspaces`, { headers: as() })).json()).toEqual({
      workspaces: [
        { id: demo, name: "demo", slug: "demo", role: "admin" },
        { id: personal, name: "ann's workspace", slug: "ann", role: "admin" },
      ],
    });
    expect((await fetch(`${base}/v1/workspaces`, { headers: { authorization: "Bearer nope" } })).status).toBe(401);
  });

  it("needs a workspace named for anything else, never the one used last", async () => {
    const unnamed = await fetch(`${base}/v1/components`, { headers: as() });
    expect(unnamed.status).toBe(400);
    expect(((await unnamed.json()) as { error: string }).error).toMatch(/2 workspaces.*app-mcp use/);
    expect((await fetch(`${base}/v1/components`, { headers: as(demo) })).status).toBe(200);
    expect((await fetch(`${base}/v1/components`, { headers: as("nope") })).status).toBe(404);

    // Environments are per workspace: one made in demo isn't in the personal workspace.
    const created = await fetch(`${base}/v1/environments`, {
      method: "POST",
      headers: { ...as("demo"), "content-type": "application/json" },
      body: JSON.stringify({ name: "staging" }),
    });
    expect(await created.json()).toMatchObject({ name: "staging", manifestUrl: store.manifestURL(demo, "staging") });
    const listed = (await (await fetch(`${base}/v1/environments`, { headers: as(personal) })).json()) as {
      environments: { name: string }[];
    };
    expect(listed.environments.map((e) => e.name)).toEqual(["prod"]);
  });

  it("refuses ambiguous names, and other people's workspaces", async () => {
    await store.createOwnWorkspace({ id: await userId("ann@acme.test"), email: "ann@acme.test", emailVerified: false }, "Demo", hosted);
    const ambiguous = await fetch(`${base}/v1/components`, { headers: as("demo") });
    expect(ambiguous.status).toBe(200); // "demo" is still the first workspace's address
    const byName = await fetch(`${base}/v1/components`, { headers: as("DEMO") });
    expect(byName.status).toBe(400);
    expect(((await byName.json()) as { error: string }).error).toMatch(/several workspaces called "DEMO"/);

    const bob = await signUp(base, "bob@other.test");
    expect((await fetch(`${base}/cli/workspace`, { headers: { cookie: bob } })).status).toBe(200);
    const bobs = (await store.listWorkspaces(await userId("bob@other.test")))[0]!.id;
    expect((await fetch(`${base}/v1/components`, { headers: as(bobs) })).status).toBe(404);
  });

  it("keeps a workspace token on its workspace, whatever the request names", async () => {
    const ci = await store.createToken(demo, "publish", "ci");
    expect((await fetch(`${base}/v1/components`, { headers: as("demo", ci) })).status).toBe(200);
    expect((await fetch(`${base}/v1/components`, { headers: as(demo, ci) })).status).toBe(200);
    expect((await fetch(`${base}/v1/components`, { headers: as(personal, ci) })).status).toBe(403);
    // A workspace token is no person: it has no workspaces to list.
    expect((await fetch(`${base}/v1/workspaces`, { headers: as(undefined, ci) })).status).toBe(401);
  });

  it("ends the person's token everywhere at logout", async () => {
    expect((await fetch(`${base}/v1/tokens/current`, { method: "DELETE", headers: as() })).status).toBe(200);
    expect((await fetch(`${base}/v1/components`, { headers: as(demo) })).status).toBe(401);
    expect((await fetch(`${base}/v1/components`, { headers: as(personal) })).status).toBe(401);
  });
});
