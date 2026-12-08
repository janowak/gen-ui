import type { Hono } from "hono";
import { enableCliLogin, isCliPath } from "./cli-login.js";
import { createAuth, signInOptions, type Auth, type AuthConfig } from "./auth.js";
import type { Database } from "./db.js";
import type { Store } from "./store.js";
import type { Assets } from "./views.js";

const SIGNED_IN = `<!doctype html><html lang="en"><head><meta charset="UTF-8"><title>app-mcp</title></head>
<body style="font:16px system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem">
<h1>You're signed in</h1><p>Publish from your terminal: run <code>app-mcp login</code> there.</p></body></html>`;

/**
 * Accounts: better-auth's sign-in (GitHub, Google, the company IdP, or a password) and `app-mcp login`,
 * which turns a browser sign-in into a person token for the CLI. Everything else is the /v1 API.
 */
export function enableAccounts(app: Hono, db: Database, store: Store, config: AuthConfig, { pages }: Pick<Assets, "pages">): Auth {
  const auth = createAuth(db, config);
  app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));

  const session = (request: Request) => auth.api.getSession({ headers: request.headers });

  // A sign-in for the CLI goes back to its page; any other lands on /.
  app.get("/sign-in", async (c) => {
    const next = c.req.query("next");
    if (await session(c.req.raw)) return c.redirect(isCliPath(next) ? next : "/");
    return c.html(pages["sign-in"]);
  });
  app.get("/auth/options", (c) => c.json(signInOptions(config)));
  app.get("/", async (c) => ((await session(c.req.raw)) ? c.html(SIGNED_IN) : c.redirect("/sign-in")));

  // `app-mcp login`: the person allows the CLI from the browser and it gets a token, with no secret to copy.
  enableCliLogin(app, store, config, pages.cli, session);
  return auth;
}
