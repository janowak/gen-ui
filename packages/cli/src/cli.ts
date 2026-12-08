#!/usr/bin/env node
import { access, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  DEFAULT_ENVIRONMENT,
  EnvironmentName,
  isPart,
  isTool,
  MAX_ENVIRONMENT_INSTRUCTIONS,
  Theme,
  type ComponentManifest,
  type Workflow,
} from "@app-mcp/format";
import { readComponentDir, readWorkflowDir, readWorkflowFile, type ComponentDir, type WorkflowFile } from "@app-mcp/runtime/local";
import type { ServeOptions } from "@app-mcp/runtime/serve";
import { credentialsFile, readCredential, removeCredential, saveCredential } from "./credentials.js";
import { init } from "./init.js";
import { login } from "./login.js";

/** app-mcp cloud. Self-hosted registries pass --url or APP_MCP_URL. */
const DEFAULT_URL = "https://api.app-mcp.com";

const USAGE = `app-mcp <command> [options]

Commands:
  guide                             How to set app-mcp up in a project, written for AI coding agents
  init [dir] [--name n]             Start a new component in dir (default .), ready for dev and publish
  dev [dir] [--port n]              Develop the component in dir (default .) in a local host; no registry needed
  serve [dirs...]                   A local MCP with these components and their workflows (default . if it
                                    is one), and their manifest for @app-mcp/sdk. See "serve options" below
  publish [dir]                     Publish the component and workflows in dir (default .)           publish
          [--line n | --new-line]   To an older line (a fix for its messages), or open a new line
  publish <name>@<version>          Serve an already published version in an environment, no rebuild  publish
  remove <name>                     Stop serving a component in an environment; versions stay       publish
  list                              Components and the version each environment serves
  env list                          Environments and their manifest URLs, for @app-mcp/sdk
  env add <name> | rm <name>        Create or delete an environment (prod always exists)             admin
  env set <name> --refresh-url <u>  Your server's refresh endpoint, called on changes ("" clears)    admin
  env set <name> --built-ins on|off The built-in render_form and render_chart                         admin
  theme <file.json> | --clear       Set or clear an environment's theme                              admin
  instructions <file.md> | --clear  Set or clear an environment's server instructions                admin
  workflow list                     List an environment's workflows
  workflow set <file>               Create or replace a workflow from a .workflow.md or .json file   publish
  workflow rm <name>                Delete a workflow                                                publish

Registry only:
  login [--no-browser]              Sign in through the browser and click Allow, no token to copy
  logout                            Sign out and revoke the token login was given
  whoami                            Who you are signed in as, the workspace commands use, its manifest
  workspaces                        The workspaces you are in, and which one commands use
  use <workspace>                   Make commands use another of your workspaces (address or name)
  members                           Who publishes to the workspace, and pending invites              admin
  members invite <email> [--role r] Invite someone (role: member, the default, or admin)             admin
  members role <email> <role>       Change a member's role                                           admin
  members rm <email>                Remove a member or cancel an invite                              admin
  token <publish|admin> <name>      Create a token for CI (--env a,b limits a publish token)         admin
  token list | rm <id>              List or revoke the workspace's tokens                            admin

Where to publish, one of:
  --out <dir>        A directory you host yourself: no registry, account or token (env APP_MCP_OUT).
                     Upload <dir>/public to --base-url and keep <dir> between publishes (git, CI cache).
  --base-url <url>   Where <dir>/public is served, ending in /. Needed the first time only.
  --url <url>        A registry (env APP_MCP_URL, default ${DEFAULT_URL})

Options:
  --token <token>    Registry token (env APP_MCP_TOKEN; default: the one from app-mcp login)
  --workspace <w>    Workspace address or name, for this command (env APP_MCP_WORKSPACE; default: app-mcp use)
  --env <name>       Environment for publish, theme, workflow and instructions (env APP_MCP_ENV, default prod)
  --json             Print the response as JSON (publish, list, env list, whoami)

Your server reads an environment's manifest with @app-mcp/sdk: connectAppMcp({ url }) and
mountAppMcp(server, { appMcp }). The manifest is public, like the views it names; no token.

On a registry, sign in with app-mcp login on your own machine: it keeps a token for you in
~/.config/app-mcp that reaches every workspace you're in, with your role in each (members publish,
admins also manage). CI uses workspace tokens instead: publish, to any environment or with --env only
to those; admin does everything.

Components are versioned as <line>.<revision>, like 3.14. A compatible publish is the next
revision of its line, and every message already rendered on that line shows it within a minute. A
breaking change (a removed or newly required prop, a new allowed domain) opens the next line:
new messages use it, older messages stay on their line. --new-line opens one for a break app-mcp
can't see; --line <n> publishes a fix to an older line.
An environment serves exactly what was last published to it. Re-publishing the same bundle is a
no-op, so CI jobs can be re-run. To serve a published version elsewhere, or to go back to one,
publish <name>@<version>.

Serve options:
  --theme <file.json>   Theme              --instructions <file.md>  Server instructions
  --port <n>            HTTP port (default 4100)     --host <name>  Interface (default 127.0.0.1)
  --stdio               Serve over stdin/stdout, for hosts that start the MCP as a command
  --suffix <name>       End tool names in _<name>, to sit next to prod's in one chat
  --refresh-url <url>   POSTed on every change, like an environment's refresh URL
  --no-build            Don't run the components' watch builds; serve dist/ as it is
Everything reloads on save: components with a vite.config are rebuilt, connected clients get the
new tools, and the manifest at /manifest.json changes for @app-mcp/sdk. Clients of /mcp only render
(no data tools); a server mounting the manifest has its own.

A component dir contains a manifest (app-mcp.component.json) and the built single-file HTML.
Built with @app-mcp/kit/vite, both are generated into dist/. A hand-written manifest sits next to
the sources and points at dist/index.html by default (override with "bundle" in the manifest).

Workflows sit next to the components they use, as <name>.workflow.md in the component dir or its
workflows/: YAML frontmatter (title, description, params) and the steps for the AI as the body.
With params a workflow is a slash command taking them; without, it is part of the instructions.
publish sends them with the component; a dir may hold only workflows.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    url: { type: "string" },
    out: { type: "string" },
    "base-url": { type: "string" },
    role: { type: "string" },
    token: { type: "string" },
    workspace: { type: "string" },
    env: { type: "string" },
    line: { type: "string" },
    "new-line": { type: "boolean" },
    clear: { type: "boolean" },
    "refresh-url": { type: "string" },
    "built-ins": { type: "string" },
    name: { type: "string" },
    json: { type: "boolean" },
    port: { type: "string" },
    theme: { type: "string" },
    instructions: { type: "string" },
    host: { type: "string" },
    stdio: { type: "boolean" },
    suffix: { type: "string" },
    "no-build": { type: "boolean" },
    "no-browser": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

function fail(message: string): never {
  console.error(`app-mcp: ${message}`);
  process.exit(1);
}

const [command, ...args] = positionals;
if (!command || values.help) {
  console.log(USAGE);
  process.exit(command ? 0 : 1);
}

const registryUrl = () => (values.url ?? (process.env.APP_MCP_URL || DEFAULT_URL)).replace(/\/$/, "");

// Only registry commands need these: `app-mcp dev` runs without a registry.
// --token, then APP_MCP_TOKEN (CI), then what `app-mcp login` saved for this registry. The workspace:
// --workspace, then APP_MCP_WORKSPACE, then the one `app-mcp use` picked. A workspace token needs none.
function registry() {
  const url = registryUrl();
  const explicit = values.token ?? (process.env.APP_MCP_TOKEN || undefined);
  const saved = explicit ? undefined : readCredential(url);
  const token =
    explicit ?? saved?.token ?? fail(`not signed in to ${url}. Run: app-mcp login   (in CI, set APP_MCP_TOKEN to a publish token)`);
  const workspace = values.workspace ?? (process.env.APP_MCP_WORKSPACE || saved?.workspace?.id);
  return { url, token, workspace };
}

/** Where a server reads what an environment serves. */
const manifestLine = (manifestUrl: string) => `  Your server reads it with @app-mcp/sdk: connectAppMcp({ url: "${manifestUrl}" })`;

async function api<T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<T> {
  const { url, token, workspace } = registry();
  const res = await fetch(`${url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(workspace ? { "x-app-mcp-workspace": workspace } : {}),
      "content-type": body instanceof Uint8Array ? "application/octet-stream" : "application/json",
    },
    body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
  }).catch((error: Error) => fail(`can't reach the registry at ${url}: ${(error.cause as Error | undefined)?.message || error.message}`));
  const json = (await res.json().catch(() => ({}))) as T & { error?: string; issues?: unknown };
  if (!res.ok) fail(`${res.status} ${json.error ?? res.statusText}${json.issues ? `\n${JSON.stringify(json.issues, null, 2)}` : ""}`);
  return json;
}

type Workspace = { id: string; name: string; slug: string; role: string };

/** The person's workspaces, one per line, marking the one commands use. `app-mcp use` takes the slug. */
const describeWorkspaces = (workspaces: Workspace[], current?: string) =>
  workspaces.length
    ? `Your workspaces:\n${workspaces.map((w) => `  ${w.id === current ? "*" : " "} ${w.slug}  ${w.name} (${w.role})`).join("\n")}\n`
    : "You aren't in any workspace yet.\n";

/** Prints the registry's response with --json, else the human-readable text. */
function print(result: unknown, text: string) {
  console.log(values.json ? JSON.stringify(result, null, 2) : text);
}

/** --env, else APP_MCP_ENV, else prod. An unset CI variable often arrives as "", which means the default. */
function environment(): string {
  const name = values.env ?? (process.env.APP_MCP_ENV || DEFAULT_ENVIRONMENT);
  if (!EnvironmentName.safeParse(name).success) fail(`--env must be lowercase letters and digits, up to 15 characters (got "${name}")`);
  return name;
}

interface Published {
  version: string;
  line: number;
  hash: string;
  created: boolean;
  opened: boolean;
  environment: string;
  environments: Record<string, string>;
  warnings: string[];
}

function printPublished(result: Published, what: string) {
  const pointers = Object.entries(result.environments)
    .map(([env, version]) => `${env}=${version}`)
    .join(" ");
  const lines = [`${what}. Now ${pointers}`];
  if (result.opened)
    lines.push(
      `Opened line ${result.line}: new messages use it, messages rendered on older lines stay on them.`,
      ...result.warnings.map((w) => `  breaking: ${w}`),
    );
  else lines.push(...result.warnings.map((w) => `warning: breaking change: ${w}`));
  print(result, lines.join("\n"));
}

interface Environment {
  name: string;
  manifestUrl: string;
  refreshUrl: string | null;
  lastRefresh: { at: string; ok: boolean; status?: number; error?: string } | null;
  builtIns: boolean;
}

function describeEnvironment(e: Environment): string {
  const line = `${e.name}  ${e.manifestUrl}${e.builtIns ? "" : "  (built-in forms and charts off)"}`;
  if (!e.refreshUrl) return line;
  const last = e.lastRefresh;
  const outcome = !last
    ? "not called yet"
    : last.ok
      ? `last call ok (${last.at})`
      : `last call failed: ${last.error ?? `HTTP ${last.status}`} (${last.at})`;
  return `${line}\n  refresh ${e.refreshUrl}  ${outcome}`;
}

/** `rating@3.14`: a version that's already published, as <line>.<revision>. */
const REF = /^([a-z][a-z0-9_]{1,40})@([1-9]\d*\.[1-9]\d*)$/;

interface ComponentSummary {
  name: string;
  environments: Record<string, string>;
  versions: string[];
}

/** Where commands publish: a registry's API, or a directory published to static hosting (--out). */
interface Target {
  publish(
    manifest: ComponentManifest,
    html: string | undefined,
    part: ComponentDir["part"],
    env: string,
    line?: number,
    newLine?: boolean,
  ): Promise<Published>;
  deploy(name: string, version: string, env: string): Promise<Published>;
  remove(name: string, env: string): Promise<void>;
  components(): Promise<ComponentSummary[]>;
  environments(): Promise<Environment[]>;
  addEnvironment(name: string): Promise<Environment>;
  removeEnvironment(name: string): Promise<void>;
  setEnvironment(name: string, settings: { refreshUrl?: string | null; builtIns?: boolean }): Promise<Environment>;
  workflows(env: string): Promise<Workflow[]>;
  saveWorkflow(workflow: Workflow, env: string): Promise<boolean>;
  deleteWorkflow(name: string, env: string): Promise<void>;
  setTheme(theme: Theme | null, env: string): Promise<void>;
  setInstructions(instructions: string | null, env: string): Promise<void>;
}

const registryTarget = (): Target => ({
  publish: (manifest, html, part, environment, line, newLine) =>
    api<Published>("POST", "/v1/components", {
      manifest,
      ...(html !== undefined ? { html } : {}),
      ...(part ? { part: { js: part.js, ...(part.css !== undefined ? { css: part.css } : {}) } } : {}),
      environment,
      ...(line !== undefined ? { line } : {}),
      ...(newLine ? { newLine: true } : {}),
    }),
  deploy: (name, version, env) => api<Published>("PUT", `/v1/components/${name}/environments/${env}`, { version }),
  remove: async (name, env) => void (await api("DELETE", `/v1/components/${name}/environments/${env}`)),
  components: async () => (await api<{ components: ComponentSummary[] }>("GET", "/v1/components")).components,
  environments: async () => (await api<{ environments: Environment[] }>("GET", "/v1/environments")).environments,
  addEnvironment: (name) => api<Environment>("POST", "/v1/environments", { name }),
  removeEnvironment: async (name) => void (await api("DELETE", `/v1/environments/${name}`)),
  setEnvironment: (name, settings) => api<Environment>("PUT", `/v1/environments/${name}`, settings),
  workflows: async (env) => (await api<{ workflows: Workflow[] }>("GET", `/v1/workflows?environment=${env}`)).workflows,
  saveWorkflow: async ({ name, ...rest }, env) =>
    (await api<{ replaced: boolean }>("PUT", `/v1/workflows/${name}?environment=${env}`, rest)).replaced,
  deleteWorkflow: async (name, env) => void (await api("DELETE", `/v1/workflows/${name}?environment=${env}`)),
  setTheme: async (theme, env) => void (await api("PUT", `/v1/theme?environment=${env}`, { theme })),
  setInstructions: async (instructions, env) => void (await api("PUT", `/v1/instructions?environment=${env}`, { instructions })),
});

/** A directory you host yourself: the same publishing as a registry, run here. */
async function staticTarget(dir: string): Promise<Target> {
  const { openStaticRegistry } = await import("@app-mcp/runtime/publish/node");
  let changed = false;
  const opened = await openStaticRegistry(dir, { baseURL: values["base-url"], onChange: () => (changed = true) }).catch((error: Error) =>
    fail(error.message),
  );
  const { publisher } = opened;
  const describe = async (name: string): Promise<Environment> => ({
    name,
    manifestUrl: publisher.manifestURL(name),
    refreshUrl: null,
    lastRefresh: null,
    builtIns: (await publisher.served(name)).builtIns,
  });
  const exists = async (name: string) => (await opened.environments()).includes(name);
  const noRefresh = () => fail("a directory has no refresh URLs: servers pick up a change at their next check (60 s by default)");
  const uploadNote = () => console.error(`  upload ${opened.publicDir} to ${opened.config.baseURL}`);
  const target: Target = {
    publish: (manifest, html, part, env, line, newLine) => publisher.publish(manifest, html, env, { line, newLine, part }),
    deploy: (name, version, env) => publisher.deployVersion(name, version, env),
    remove: (name, env) => publisher.removeComponent(name, env),
    components: () => publisher.listComponents(),
    environments: async () => Promise.all((await opened.environments()).map(describe)),
    // An environment exists once it has a manifest.
    addEnvironment: async (name) => {
      if (await exists(name)) fail(`environment "${name}" already exists`);
      await publisher.createEnvironment(name);
      changed = true;
      return describe(name);
    },
    removeEnvironment: async (name) => {
      if (name === DEFAULT_ENVIRONMENT) fail(`${DEFAULT_ENVIRONMENT} can't be deleted`);
      if (!(await exists(name))) fail(`environment "${name}" doesn't exist`);
      await publisher.deleteEnvironment(name);
      changed = true;
    },
    setEnvironment: async (name, { refreshUrl, builtIns }) => {
      if (refreshUrl !== undefined) noRefresh();
      if (builtIns !== undefined) await publisher.setBuiltIns(name, builtIns);
      return describe(name);
    },
    workflows: (env) => publisher.listWorkflows(env),
    saveWorkflow: (workflow, env) => publisher.saveWorkflow(env, workflow),
    deleteWorkflow: (name, env) => publisher.deleteWorkflow(env, name),
    setTheme: (theme, env) => publisher.setTheme(env, theme),
    setInstructions: (instructions, env) => publisher.setInstructions(env, instructions),
  };
  // A change rewrites files under public/: say where they go once the command is done.
  process.on("beforeExit", () => {
    if (changed) uploadNote();
    changed = false;
  });
  // Refusals read like the registry's.
  return Object.fromEntries(
    Object.entries(target).map(([key, run]) => [
      key,
      (...args: unknown[]) =>
        (run as (...a: unknown[]) => Promise<unknown>)(...args).catch((error: Error & { status?: number }) =>
          fail(error.status ? `${error.status} ${error.message}` : error.message),
        ),
    ]),
  ) as unknown as Target;
}

const outDir = () => values.out ?? (process.env.APP_MCP_OUT || undefined);
let chosen: Promise<Target> | undefined;
/** --out (or APP_MCP_OUT) publishes to a directory; otherwise to the registry. */
const target = () => (chosen ??= outDir() ? staticTarget(outDir()!) : Promise.resolve(registryTarget()));

/** For commands that only a registry has. */
function registryOnly(what: string) {
  if (outDir()) fail(`${what} is for a registry; a directory published with --out has no accounts`);
}

async function deploy(name: string, version: string) {
  const env = environment();
  const result = await (await target()).deploy(name, version, env);
  printPublished(result, `${env} serves ${name}@${version} (hash ${result.hash})`);
}

async function publish(dir: string) {
  const ref = REF.exec(dir);
  if (ref) return deploy(ref[1]!, ref[2]!);
  const env = environment();
  const [component, workflows] = await Promise.all([
    readComponentDir(dir).catch((error: Error) => error),
    readWorkflowDir(dir).catch((error: Error) => fail(error.message)),
  ]);
  if (component instanceof Error && !workflows.length) fail(`${component.message}, and no *.workflow.md files`);
  if (!(component instanceof Error)) await publishComponent(component, env);
  for (const file of workflows) await publishWorkflow(file, env);
}

async function publishComponent({ manifest, html, part }: ComponentDir, env: string) {
  const { name } = manifest;
  if (values.line !== undefined && values["new-line"]) fail("pass --line or --new-line, not both");
  const line = values.line === undefined ? undefined : Number(values.line);
  if (line !== undefined && !(Number.isInteger(line) && line >= 1)) fail(`--line must be a line number, like 3 (got "${values.line}")`);
  const result = await (await target()).publish(manifest, html, part, env, line, values["new-line"]);
  const what = result.created
    ? `Published ${name}@${result.version} to ${env}`
    : `${name}@${result.version} was already published with this bundle; ${env} serves it`;
  printPublished(result, `${what} (hash ${result.hash})`);
}

const describeWorkflow = (w: Workflow) =>
  w.params.length ? `/${w.name} (${w.params.map((p) => (p.required ? p.name : `${p.name}?`)).join(", ")})` : w.name;

async function publishWorkflow({ workflow }: WorkflowFile, env: string) {
  const replaced = await (await target()).saveWorkflow(workflow, env);
  print(
    { replaced },
    `${replaced ? "Updated" : "Published"} workflow ${describeWorkflow(workflow)} in ${env}${workflow.params.length ? "" : " (in the instructions)"}`,
  );
}

interface KitDev {
  startDev(options: { root: string; port?: number }): Promise<{ printUrls(): void; bindCLIShortcuts(options: { print: boolean }): void }>;
  watchBuild?(options: { root: string; onBuild?(error?: Error): void }): Promise<{ close(): Promise<void> }>;
}

/** @app-mcp/kit's dev tools, resolved from the component so they match the kit it builds with. */
async function kitDev(root: string): Promise<KitDev | undefined> {
  let entry: string;
  try {
    entry = createRequire(resolve(root, "package.json")).resolve("@app-mcp/kit/dev");
  } catch {
    return undefined;
  }
  return (await import(pathToFileURL(entry).href)) as KitDev;
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );
const VITE_CONFIGS = ["vite.config.ts", "vite.config.mts", "vite.config.js", "vite.config.mjs"];

/** Runs the component's dev server with the local host from @app-mcp/kit, resolved from the component. */
async function dev(dir: string) {
  const root = resolve(dir);
  const { startDev } = (await kitDev(root)) ?? fail(`@app-mcp/kit not found from ${root}. Add it to the component: pnpm add @app-mcp/kit`);
  const port = values.port === undefined ? undefined : Number(values.port);
  const server = await startDev({ root, port }).catch((error: Error) => fail(error.message));
  console.log("\n  app-mcp dev: props form, theme and mock tools for your component\n");
  server.printUrls();
  server.bindCLIShortcuts({ print: true });
}

/** A local app-mcp MCP for these component dirs: no registry, account or token. */
async function serve(dirs: string[]) {
  const log = (line: string) => console.error(`  ${line}`);
  // Over stdio, stdout carries the protocol: anything else printed there would break it.
  if (values.stdio) console.log = console.error;
  if (!dirs.length) {
    const here = ["app-mcp.component.json", "dist/app-mcp.component.json", ...VITE_CONFIGS].map((file) => resolve(file));
    if ((await Promise.all(here.map(exists))).some(Boolean)) dirs = ["."];
  }
  const suffix =
    values.suffix === undefined
      ? undefined
      : EnvironmentName.safeParse(values.suffix).success
        ? values.suffix
        : fail(`--suffix: lowercase letters and digits, up to 15 characters`);
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && !Number.isInteger(port)) fail("--port must be a number");

  const build: ServeOptions["build"] = async (dir, onBuild) => {
    const root = resolve(dir);
    if (values["no-build"] || !(await Promise.all(VITE_CONFIGS.map((file) => exists(resolve(root, file))))).some(Boolean)) return undefined;
    const kit = await kitDev(root);
    if (!kit?.watchBuild) {
      log(`not building ${dir}: @app-mcp/kit with watchBuild not found from it; serving its dist/ as it is`);
      return undefined;
    }
    log(`building ${dir} (rebuilds on save)`);
    return kit.watchBuild({ root, onBuild });
  };

  const { startServe } = await import("@app-mcp/runtime/serve");
  const served = await startServe({
    dirs,
    theme: values.theme,
    instructions: values.instructions,
    port,
    host: values.host,
    stdio: values.stdio,
    suffix,
    refreshUrl: values["refresh-url"],
    build,
    log,
  }).catch((error: Error) => fail(error.message));

  const components = served.catalog.components();
  const tools = components.filter((c) => isTool(c.manifest)).map((c) => `render_${c.manifest.name}${suffix ? `_${suffix}` : ""}`);
  const parts = components.filter((c) => isPart(c.manifest)).map((c) => c.manifest.name);
  if (parts.length && served.url) tools.push(`render_view${suffix ? `_${suffix}` : ""} (parts: ${parts.join(", ")})`);
  const workflows = (await served.catalog.snapshot(suffix ?? DEFAULT_ENVIRONMENT))?.catalog.workflows ?? [];
  const lines = [`serving render_form, render_chart${tools.length ? `, ${tools.join(", ")}` : ""}`];
  if (workflows.length) lines.push(`workflows: ${workflows.map(describeWorkflow).join(", ")}`);
  if (served.url) {
    lines.unshift(
      `app-mcp serve: ${served.url}`,
      `Claude Code: claude mcp add --transport http app-mcp ${served.url}`,
      `@app-mcp/sdk:  connectAppMcp({ url: "${new URL("/manifest.json", served.url).href}" })`,
    );
  } else {
    lines.unshift("app-mcp serve over stdio");
  }
  console.error(`\n${lines.map((line) => `  ${line}`).join("\n")}\n`);

  const stop = () => void served.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  if (values.stdio) process.stdin.on("close", stop);
}

switch (command) {
  case "guide":
    console.log((await readFile(new URL("../guide.md", import.meta.url), "utf8")).trim());
    break;
  case "login": {
    registryOnly("login");
    const url = registryUrl();
    const signedIn = await login(url, { browser: !values["no-browser"], log: (line) => console.error(line) }).catch((error: Error) =>
      fail(`sign-in failed: ${(error.cause as Error | undefined)?.message || error.message}`),
    );
    // Commands use the workspace the person used last until `app-mcp use` picks another.
    const first = signedIn.workspaces[0];
    saveCredential(url, {
      token: signedIn.token,
      email: signedIn.email,
      ...(first ? { workspace: { id: first.id, name: first.name } } : {}),
    });
    const others =
      signedIn.workspaces.length > 1
        ? `\n\n${describeWorkspaces(signedIn.workspaces, first?.id)}\nSwitch with: app-mcp use <workspace>`
        : "";
    console.log(
      `Signed in as ${signedIn.email}. The token is saved in ${credentialsFile()}.` +
        (first ? ` Commands use the ${first.name} workspace (${first.role}).` : "") +
        others,
    );
    break;
  }
  case "logout": {
    registryOnly("logout");
    const url = registryUrl();
    const saved = readCredential(url) ?? fail(`not signed in to ${url}`);
    const who = saved.email ?? saved.workspace?.name ?? url;
    // Revoke first, so a signed-out machine leaves no working token behind. An already revoked one answers 401.
    const res = await fetch(`${url}/v1/tokens/current`, { method: "DELETE", headers: { authorization: `Bearer ${saved.token}` } }).catch(
      () => undefined,
    );
    removeCredential(url);
    console.log(
      res?.ok || res?.status === 401
        ? `Signed out ${who} and revoked the token.`
        : `Signed out ${who} on this machine, but the registry couldn't be reached to revoke the token.`,
    );
    break;
  }
  case "whoami": {
    registryOnly("whoami");
    const { url } = registry();
    type Me = {
      person?: { email: string };
      workspace?: { id: string; name: string };
      scope?: string;
      environments?: string[];
      manifestUrl?: string;
      workspaces?: Workspace[];
    };
    const me = await api<Me>("GET", "/v1/whoami");
    const as = me.person ? `as ${me.person.email} ` : "";
    if (!me.workspace) {
      print(
        { ...me, url },
        `Signed in ${as}at ${url}, with no workspace picked.\n\n${describeWorkspaces(me.workspaces ?? [])}\nPick one with: app-mcp use <workspace>`,
      );
      break;
    }
    const limited = me.environments ? `, limited to ${me.environments.join(", ")}` : "";
    const access = me.person
      ? me.scope === "admin"
        ? "as an admin"
        : "as a member (publishes)"
      : `with ${me.scope === "admin" ? "an" : "a"} ${me.scope} token${limited}`;
    print(
      { ...me, url },
      `Signed in ${as}to the ${me.workspace.name} workspace at ${url} ${access}.\n\n` +
        `prod's manifest (app-mcp env list shows the others): ${me.manifestUrl}\n${manifestLine(me.manifestUrl!)}`,
    );
    break;
  }
  case "workspaces": {
    registryOnly("workspaces");
    const { workspace } = registry();
    const { workspaces } = await api<{ workspaces: Workspace[] }>("GET", "/v1/workspaces");
    print({ workspaces, current: workspace ?? null }, `${describeWorkspaces(workspaces, workspace)}\nSwitch with: app-mcp use <workspace>`);
    break;
  }
  case "use": {
    registryOnly("use");
    const named = args.join(" ").trim() || fail("usage: app-mcp use <workspace address or name>   (app-mcp workspaces lists them)");
    const url = registryUrl();
    const saved = readCredential(url) ?? fail(`not signed in to ${url}. Run: app-mcp login`);
    const { workspaces } = await api<{ workspaces: Workspace[] }>("GET", "/v1/workspaces");
    const byName = workspaces.filter((w) => w.name.toLowerCase() === named.toLowerCase());
    const picked =
      workspaces.find((w) => w.id === named || w.slug === named) ??
      (byName.length === 1
        ? byName[0]
        : fail(
            byName.length
              ? `several workspaces are called "${named}"; use its id.\n\n${describeWorkspaces(byName)}`
              : `you aren't in a workspace called "${named}".\n\n${describeWorkspaces(workspaces)}`,
          ))!;
    saveCredential(url, { ...saved, workspace: { id: picked.id, name: picked.name } });
    console.log(`Commands now use the ${picked.name} workspace (${picked.role}).`);
    break;
  }
  case "init": {
    const dir = args[0] ?? ".";
    const name = await init(dir, values.name).catch((error: Error) => fail(error.message));
    const cd = dir === "." ? "" : `cd ${dir} && `;
    console.log(`Created the ${name} component in ${resolve(dir)}.

  ${cd}npm install
  npm run dev              # try it in a local host
  npm run app-mcp:publish  # publish it (see app-mcp guide: a registry, or a directory you host)

AGENTS.md in it tells an AI coding agent how to work on the component.`);
    break;
  }
  case "dev":
    await dev(args[0] ?? ".");
    break;
  case "serve":
    await serve(args);
    break;
  case "publish":
    await publish(args[0] ?? ".");
    break;
  case "remove": {
    const name = args[0] ?? fail("usage: app-mcp remove <name> [--env e]");
    const env = environment();
    await (await target()).remove(name, env);
    console.log(
      `${env} no longer serves ${name}. Its versions stay published: app-mcp publish ${name}@<version> --env ${env} serves one again.`,
    );
    break;
  }
  case "list": {
    const [components, environments] = await Promise.all([(await target()).components(), (await target()).environments()]);
    const lines = components.map((c) => {
      const served = environments.filter((e) => c.environments[e.name]).map((e) => `${e.name}=${c.environments[e.name]}`);
      return `${c.name}  ${served.length ? served.join("  ") : "(not served)"}  (${c.versions.length} versions)`;
    });
    print({ components }, lines.length ? lines.join("\n") : "No components yet.");
    break;
  }
  case "env": {
    const [action = "list", name] = args;
    if (action === "list") {
      const environments = await (await target()).environments();
      print({ environments }, environments.map(describeEnvironment).join("\n"));
    } else if (action === "set") {
      const usage = 'usage: app-mcp env set <name> [--refresh-url <url>] [--built-ins on|off]  (--refresh-url "" clears it)';
      const env = name ?? fail(usage);
      const url = values["refresh-url"];
      const builtIns = values["built-ins"];
      if (url === undefined && builtIns === undefined) fail(usage);
      if (builtIns !== undefined && builtIns !== "on" && builtIns !== "off") fail("--built-ins must be on or off");
      const updated = await (
        await target()
      ).setEnvironment(env, {
        ...(url !== undefined ? { refreshUrl: url || null } : {}),
        ...(builtIns !== undefined ? { builtIns: builtIns === "on" } : {}),
      });
      const lines = [];
      if (url !== undefined) {
        lines.push(
          updated.refreshUrl
            ? `${env} calls ${updated.refreshUrl} after every publish, theme, instructions or workflow change.`
            : `${env} has no refresh URL; servers pick up changes at their next check.`,
        );
      }
      if (builtIns !== undefined)
        lines.push(`${env} ${updated.builtIns ? "offers" : "no longer offers"} the built-in render_form and render_chart.`);
      print(updated, lines.join("\n"));
    } else if (action === "add") {
      const created = await (await target()).addEnvironment(name ?? fail("usage: app-mcp env add <name>"));
      print(
        created,
        `Created ${created.name}. Its manifest: ${created.manifestUrl}\nPublish to it with: app-mcp publish --env ${created.name}`,
      );
    } else if (action === "rm") {
      await (await target()).removeEnvironment(name ?? fail("usage: app-mcp env rm <name>"));
      console.log(
        `Deleted ${name} with what it served: its components' lines, theme, instructions and workflows. Published versions stay.`,
      );
    } else fail("usage: app-mcp env list | add <name> | rm <name> | set <name> [--refresh-url <url>] [--built-ins on|off]");
    break;
  }
  case "theme": {
    const theme = values.clear
      ? null
      : Theme.parse(JSON.parse(await readFile(args[0] ?? fail("usage: app-mcp theme <file.json> | --clear"), "utf8")));
    const env = environment();
    await (await target()).setTheme(theme, env);
    console.log(theme ? `Theme updated in ${env}.` : `Theme cleared in ${env}.`);
    break;
  }
  case "token": {
    registryOnly("token");
    const [scope, name] = args;
    if (scope === "list") {
      type Token = { id: string; name: string; scope: string; environments: string[] | null; createdAt: string };
      const { tokens } = await api<{ tokens: Token[] }>("GET", "/v1/tokens");
      print(
        { tokens },
        tokens.length
          ? tokens
              .map((t) => `${t.id}  ${t.scope}  ${t.name}${t.environments ? ` (${t.environments.join(", ")})` : ""}  ${t.createdAt}`)
              .join("\n")
          : "No tokens yet.",
      );
      break;
    }
    if (scope === "rm") {
      await api("DELETE", `/v1/tokens/${name ?? fail("usage: app-mcp token rm <id>   (app-mcp token list shows them)")}`);
      console.log(`Revoked ${name}: CI using it gets 401 from its next request.`);
      break;
    }
    if (!scope || !name) fail("usage: app-mcp token <publish|admin> <name> [--env a,b] | list | rm <id>");
    // Only an explicit --env limits a token; APP_MCP_ENV is for publishing.
    const environments = values.env
      ?.split(",")
      .map((e) => e.trim())
      .filter(Boolean);
    const result = await api<{ token: string }>("POST", "/v1/tokens", { scope, name, environments });
    console.log(result.token);
    break;
  }
  case "members": {
    registryOnly("members");
    const [action = "list", email, role] = args;
    type Members = { members: { email: string | null; name: string | null; role: string }[]; invites: { email: string; role: string }[] };
    const describe = ({ members, invites }: Members) =>
      [
        ...members.map((m) => `${m.email ?? "(no email)"}  ${m.role}${m.name && m.name !== m.email ? `  ${m.name}` : ""}`),
        ...invites.map((i) => `${i.email}  ${i.role}  (invited, hasn't signed in yet)`),
      ].join("\n");
    const usage = "usage: app-mcp members | invite <email> [--role member|admin] | role <email> <member|admin> | rm <email>";
    let result: Members;
    if (action === "list") result = await api<Members>("GET", "/v1/members");
    else if (action === "invite")
      result = await api<Members>("POST", "/v1/members", { email: email ?? fail(usage), role: values.role ?? "member" });
    else if (action === "role")
      result = await api<Members>("PUT", `/v1/members/${encodeURIComponent(email ?? fail(usage))}`, { role: role ?? fail(usage) });
    else if (action === "rm") result = await api<Members>("DELETE", `/v1/members/${encodeURIComponent(email ?? fail(usage))}`);
    else fail(usage);
    print(result, describe(result));
    break;
  }
  case "workflow": {
    const [action, arg] = args;
    const env = environment();
    if (action === "list") {
      const workflows = await (await target()).workflows(env);
      print(
        { workflows },
        workflows.length ? workflows.map((w) => `${describeWorkflow(w)}  ${w.description}`).join("\n") : `No workflows in ${env} yet.`,
      );
    } else if (action === "set") {
      const file = await readWorkflowFile(arg ?? fail("usage: app-mcp workflow set <file> [--env e]")).catch((error: Error) =>
        fail(error.message),
      );
      await publishWorkflow(file, env);
    } else if (action === "rm") {
      await (await target()).deleteWorkflow(arg ?? fail("usage: app-mcp workflow rm <name> [--env e]"), env);
      console.log(`Deleted workflow ${arg} from ${env}.`);
    } else fail("usage: app-mcp workflow list | set <file> | rm <name> [--env e]");
    break;
  }
  case "instructions": {
    const env = environment();
    const instructions = values.clear
      ? null
      : (await readFile(args[0] ?? fail("usage: app-mcp instructions <file.md> | --clear [--env e]"), "utf8")).trim();
    if (instructions && instructions.length > MAX_ENVIRONMENT_INSTRUCTIONS)
      fail(`instructions are ${instructions.length} characters; at most ${MAX_ENVIRONMENT_INSTRUCTIONS}`);
    await (await target()).setInstructions(instructions, env);
    console.log(
      instructions ? `Instructions saved in ${env}. Hosts get them on their next connection.` : `Instructions cleared in ${env}.`,
    );
    break;
  }
  default:
    fail(`unknown command "${command}"\n\n${USAGE}`);
}
