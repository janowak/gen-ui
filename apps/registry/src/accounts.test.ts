import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Store } from "./app.js";
import { cliLogin, cliRequest, signUp, testAccounts, TEST_PAGES } from "./testing.js";

// Accounts on a self-hosted registry: people sign in only to run `app-mcp login`, which gives the CLI a
// token for the person. The first to sign in admins the workspace; the rest publish as members.

let base: string;
let store: Store;
let workspace: string;
let ann: string;

const get = (path: string, cookie?: string) => fetch(`${base}${path}`, { headers: cookie ? { cookie } : {}, redirect: "manual" });
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base, ...headers },
    body: JSON.stringify(body),
  });
const api = (method: string, path: string, token: string, body?: unknown) =>
  fetch(`${base}/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeAll(async () => {
  ({ base, store } = await testAccounts());
  workspace = await store.createWorkspace("acme");
});

afterEach(() => vi.restoreAllMocks());

describe("sign-in pages", () => {
  it("send signed-out people to sign in, and say which sign-ins are on", async () => {
    const home = await get("/");
    expect(home.status).toBe(302);
    expect(home.headers.get("location")).toBe("/sign-in");
    const page = await get("/sign-in");
    expect(page.status).toBe(200);
    expect(await page.text()).toBe(TEST_PAGES["sign-in"]);
    expect(await (await get("/auth/options")).json()).toEqual({ github: false, google: false, sso: null, password: true });
  });

  it("send signed-in people on: to the CLI's page they came from, else to the signed-in page", async () => {
    ann = await signUp(base, "ann@acme.test");
    const home = await get("/", ann);
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("app-mcp login");
    expect((await get("/sign-in", ann)).headers.get("location")).toBe("/");
    const next = "/cli?port=51234&state=abc";
    expect((await get(`/sign-in?next=${encodeURIComponent(next)}`, ann)).headers.get("location")).toBe(next);
    // Only the CLI's own page: never another site.
    expect((await get(`/sign-in?next=${encodeURIComponent("https://evil.test/cli?x")}`, ann)).headers.get("location")).toBe("/");
  });
});

describe("app-mcp login", () => {
  it("opens the CLI page after sign-in", async () => {
    const signedOut = await get("/cli?port=51234&state=abc");
    expect(signedOut.status).toBe(302);
    expect(signedOut.headers.get("location")).toBe(`/sign-in?next=${encodeURIComponent("/cli?port=51234&state=abc")}`);
    const page = await get("/cli?port=51234&state=abc", ann);
    expect(await page.text()).toBe(TEST_PAGES.cli);
  });

  it("shows who is signing in, joining the workspace at the first sign-in", async () => {
    expect((await get("/cli/workspace")).status).toBe(401);
    expect(await (await get("/cli/workspace", ann)).json()).toEqual({ email: "ann@acme.test" });
    // The first person in a self-hosted registry admins it.
    expect(await store.listMembers(workspace)).toMatchObject({ members: [{ email: "ann@acme.test", role: "admin" }] });
  });

  it("approves only same-origin requests from a signed-in person with a complete link", async () => {
    const { body } = cliRequest();
    expect((await post("/cli/approve", body, { cookie: ann, origin: "https://evil.test" })).status).toBe(403);
    expect((await post("/cli/approve", body)).status).toBe(401);
    expect((await post("/cli/approve", { ...body, challenge: "short" }, { cookie: ann })).status).toBe(400);
    expect((await post("/cli/approve", { ...body, port: 80 }, { cookie: ann })).status).toBe(400);

    const approved = await post("/cli/approve", body, { cookie: ann });
    expect(approved.status).toBe(200);
    const url = new URL(((await approved.json()) as { url: string }).url);
    expect(url.origin).toBe("http://127.0.0.1:51234");
    expect(url.pathname).toBe("/callback");
    expect(url.searchParams.get("state")).toBe(body.state);
    expect(url.searchParams.get("code")).toBeTruthy();
  });

  it("trades the code for a person token once, only with the verifier that started it", async () => {
    const { verifier, body } = cliRequest();
    const approved = await post("/cli/approve", body, { cookie: ann });
    const code = new URL(((await approved.json()) as { url: string }).url).searchParams.get("code")!;
    const trade = async (payload: unknown) => {
      const res = await post("/cli/token", payload);
      return { status: res.status, body: (await res.json()) as { error?: string; token?: string } };
    };

    expect(await trade({ code, verifier: cliRequest().verifier })).toEqual({
      status: 400,
      body: { error: "This sign-in was started by another app-mcp login." },
    });
    const [payload, signature] = code.split(".");
    const forged = `${Buffer.from(JSON.stringify({ token: "x", challenge: body.challenge, expires: Date.now() + 60_000 })).toString("base64url")}.${signature}`;
    expect((await trade({ code: forged, verifier })).body.error).toMatch(/expired/);
    expect((await trade({ code: payload, verifier })).status).toBe(400);

    const traded = await trade({ code, verifier });
    expect(traded.status).toBe(200);
    expect(traded.body).toEqual({
      token: expect.stringMatching(/^gnu_person_/),
      email: "ann@acme.test",
      workspaces: [{ id: workspace, name: "acme", slug: "acme", role: "admin" }],
    });
    expect(await trade({ code, verifier })).toEqual({
      status: 400,
      body: { error: "This sign-in was already used. Run app-mcp login again." },
    });
  });

  it("refuses a code after two minutes", async () => {
    const { verifier, body } = cliRequest();
    const approved = await post("/cli/approve", body, { cookie: ann });
    const code = new URL(((await approved.json()) as { url: string }).url).searchParams.get("code")!;
    const later = Date.now() + 121_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    const res = await post("/cli/token", { code, verifier });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("This sign-in expired. Run app-mcp login again.");
  });

  it("gives an admin's CLI admin scope; logout ends the token", async () => {
    const { token } = await cliLogin(base, ann);
    expect(await (await api("GET", "/whoami", token)).json()).toEqual({
      person: { email: "ann@acme.test", name: "ann" },
      workspace: { id: workspace, name: "acme", slug: "acme" },
      scope: "admin",
      manifestUrl: store.manifestURL(workspace, "prod"),
      workspaces: [{ id: workspace, name: "acme", slug: "acme", role: "admin" }],
    });
    expect((await api("POST", "/environments", token, { name: "staging" })).status).toBe(201);
    expect((await api("DELETE", "/tokens/current", token)).status).toBe(200);
    expect((await api("GET", "/components", token)).status).toBe(401);
  });

  it("gives a member's CLI publish scope: it publishes, but doesn't manage", async () => {
    const bob = await signUp(base, "bob@acme.test");
    const { token, workspaces } = await cliLogin(base, bob);
    expect(workspaces).toEqual([{ id: workspace, name: "acme", slug: "acme", role: "member" }]);
    expect(await (await api("GET", "/whoami", token)).json()).toMatchObject({ scope: "publish" });
    const published = await api("POST", "/components", token, {
      manifest: { name: "rating", description: "Ask for a rating.", props: { type: "object" } },
      html: "<!doctype html><html><body>rating</body></html>",
      environment: "staging",
    });
    expect(published.status).toBe(201);
    const refused = await api("POST", "/tokens", token, { scope: "publish", name: "ci" });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "Only admins of acme can do this; you're a member there." });
  });
});

describe("the sign-up gate", () => {
  it("keeps people who may not have a workspace from getting a CLI token", async () => {
    const gated = await testAccounts({ mode: "hosted", allowedEmails: ["@acme.test"] });
    // Password sign-ups have no verified email, so they never pass a list.
    const eve = await signUp(gated.base, "eve@acme.test");
    const shown = await fetch(`${gated.base}/cli/workspace`, { headers: { cookie: eve } });
    expect(shown.status).toBe(403);
    expect(((await shown.json()) as { error: string }).error).toMatch(/eve@acme.test isn't in an app-mcp workspace/);
    const approve = await fetch(`${gated.base}/cli/approve`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: gated.base, cookie: eve },
      body: JSON.stringify(cliRequest().body),
    });
    expect(approve.status).toBe(403);
    expect(await gated.store.countWorkspaces()).toBe(0);
  });
});
