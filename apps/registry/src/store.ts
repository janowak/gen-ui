import { viewDocument, type UiDocument } from "@app-mcp/runtime";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  DEFAULT_ENVIRONMENT,
  MAX_ICON_BYTES,
  type Branding,
  type Catalog,
  type CatalogComponent,
  type ComponentManifest,
  componentMetadata,
  isPart,
  isTool,
  compareVersions,
  MAX_BUNDLE_BYTES,
  parseVersion,
  type IconType,
  type Theme,
  type Workflow,
  MAX_INSTRUCTIONS,
  serverInstructions,
  slugify,
  WorkspaceSlug,
} from "@app-mcp/format";
import { lineBreaks } from "./compat.js";
import { statement, type Database, type Statement } from "./db.js";
import { readJson, update, type RegistryFiles } from "./files.js";
import type { Quotas } from "./quotas.js";
import {
  assetURL,
  externalize,
  pointerKey,
  putPartFile,
  VIEW_POINTER,
  viewRuntimeKey,
  writePointer,
  type StaticHosting,
} from "./static-assets.js";

/** One published version in a component's log. Records are only ever added. */
interface LogRecord {
  /** `<line>.<revision>` */
  version: string;
  /** Hash of the bundle as it is stored and served. */
  hash: string;
  /** Hash of the bundle as it was built, before static hosting moved its scripts and styles out: what a re-publish is compared with. */
  sourceHash: string;
  manifest: ComponentManifest;
  /** The part's module and styles, as asset keys. Set for a component that is a part. */
  part?: PartKeys;
  at: string;
}

/** A part's files in static hosting: content-addressed keys, `<sha256>.js` and `<sha256>.css`. */
export interface PartKeys {
  js: string;
  css?: string;
}
interface ComponentLog {
  records: LogRecord[];
}

/** What a line of a component serves in one environment. */
export interface ServedLine {
  version: string;
  hash: string;
  manifest: ComponentManifest;
  part?: PartKeys;
}

/** The parts an environment's `render_view` page loads: the current line of every component that is one. */
export function servedParts(state: EnvironmentFile): Record<string, PartKeys> {
  const parts: Record<string, PartKeys> = {};
  for (const [name, component] of Object.entries(state.components).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const line = currentLine(component);
    if (line?.part && isPart(line.manifest)) parts[name] = line.part;
  }
  return parts;
}
export interface ServedComponent {
  /** The line new messages get (the component's tool); null once the component was removed from the environment. */
  current: number | null;
  /** Every line the environment has served, by line number: messages rendered on one keep loading it. */
  lines: Record<string, ServedLine>;
}
/** An environment's catalog file: everything it serves. `revision` goes up by one with every change. */
export interface EnvironmentFile {
  revision: number;
  theme: Theme | null;
  instructions: string | null;
  workflows: Workflow[];
  builtIns: boolean;
  components: Record<string, ServedComponent>;
}

const emptyEnvironment = (): EnvironmentFile => ({
  revision: 0,
  theme: null,
  instructions: null,
  workflows: [],
  builtIns: true,
  components: {},
});

const logKey = (workspaceId: string, name: string) => `w/${workspaceId}/components/${name}.json`;
const bundleKey = (workspaceId: string, hash: string) => `w/${workspaceId}/bundles/${hash}.json`;
const environmentKey = (workspaceId: string, environment: string) => `w/${workspaceId}/environments/${environment}.json`;

export const currentLine = (component: ServedComponent | undefined): ServedLine | undefined =>
  component && component.current !== null ? component.lines[component.current] : undefined;

/** The catalog an environment's MCP is built from: the line of each component new messages get. */
export function toCatalog(environment: string, state: EnvironmentFile): Catalog {
  const components: CatalogComponent[] = Object.entries(state.components)
    .flatMap(([name, component]) => {
      const line = currentLine(component);
      return line ? [{ name, version: line.version, ref: String(component.current), hash: line.hash, manifest: line.manifest }] : [];
    })
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  return {
    environment,
    theme: state.theme,
    components,
    instructions: state.instructions,
    workflows: state.workflows,
    builtIns: state.builtIns,
  };
}

export interface PublishOptions {
  /** Publish to this line, whatever the change: a fix for messages rendered on an older line. */
  line?: number;
  /** Open a new line, whatever the change: for a break the registry can't see (behaviour, tool results). */
  newLine?: boolean;
  /** The part's module and styles, as built (`dist/part.js`, `dist/part.css`). For a component that is a part. */
  part?: { js: string; css?: string };
}

const bundleHash = (html: string, resourceMeta?: Record<string, unknown>) =>
  sha256(resourceMeta ? JSON.stringify({ html, _meta: resourceMeta }) : html).slice(0, 16);

export type Scope = "server" | "publish" | "admin";
export type Role = "member" | "admin";

export interface Membership {
  workspaceId: string;
  userId: string;
  role: Role;
  /** Active environment in the management MCP: what previews, theme and workflows show. */
  environment: string;
}

export interface TokenSummary {
  id: string;
  name: string;
  scope: Scope;
  environments: string[] | null;
  createdAt: string;
  /** False for a token made in chat whose secret no one has revealed yet: it authenticates nothing. */
  revealed: boolean;
}

export interface WorkspaceInfo {
  id: string;
  name: string;
  /** Its end-user MCP lives at /w/<slug>/mcp. */
  slug: string;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  slug: string;
  role: Role;
  /** The one the web console shows and the CLI and connector pages preselect. */
  active: boolean;
}

/** Who signed in, as membership decisions need it. */
export interface SignedInUser {
  id: string;
  email: string;
  emailVerified: boolean;
  name?: string;
}

export interface MembershipOptions {
  mode: "hosted" | "self-hosted";
  adminEmails: string[];
  allowedEmails?: string[];
}

/**
 * The sign-up gate: whether the person may get a workspace of their own. With `allowedEmails` set, only
 * listed verified emails (or `@domain` entries) and admin emails pass; without it, everyone.
 */
function passesSignUpGate(user: SignedInUser, options: MembershipOptions): boolean {
  const allowed = options.allowedEmails ?? [];
  if (allowed.length === 0) return true;
  if (!user.emailVerified) return false;
  const email = user.email.toLowerCase();
  return allowed.includes(email) || allowed.includes(email.slice(email.lastIndexOf("@"))) || options.adminEmails.includes(email);
}

export interface MemberSummary {
  userId: string;
  name: string | null;
  email: string | null;
  role: Role;
}

export interface InviteSummary {
  email: string;
  role: Role;
}

export interface TokenInfo {
  id: string;
  workspaceId: string;
  scope: Scope;
  /** Environments a publish token may publish to; null means all. */
  environments: string[] | null;
}

export class RegistryError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The workspace's connector branding; the icon's bytes are served separately. */
export interface WorkspaceBranding extends Branding {
  icon: { type: IconType; hash: string } | null;
}

/** The icon's format, read from its bytes rather than trusted from the upload. */
export function sniffIcon(bytes: Uint8Array): IconType | undefined {
  const starts = (...magic: number[]) => magic.every((b, i) => bytes[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x52, 0x49, 0x46, 0x46) && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return "image/webp";
  const head = new TextDecoder().decode(bytes.slice(0, 512)).trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) return "image/svg+xml";
  return undefined;
}

const now = () => new Date().toISOString();

/** A person's memberships, the active one first: the highest rank, else the one joined last. */
const ACTIVE_FIRST = "m.active_rank DESC, m.created_at DESC";
/** One more than the person's (`user`, a SQL parameter) highest rank: what makes a membership the active one. */
const nextRank = (user: string) => `(SELECT COALESCE(MAX(active_rank), 0) + 1 FROM members WHERE user_id = ${user})`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const newSecret = (scope: Scope) => `gnu_${scope}_${randomBytes(24).toString("base64url")}`;

type EnvironmentRow = { name: string; refresh_url: string | null; last_refresh: string | null };
const ENVIRONMENT_COLUMNS = "name, refresh_url, last_refresh";
const environmentInfo = (row: EnvironmentRow, state: EnvironmentFile): EnvironmentInfo => ({
  name: row.name,
  revision: state.revision,
  refreshUrl: row.refresh_url,
  lastRefresh: row.last_refresh ? (JSON.parse(row.last_refresh) as LastRefresh) : null,
  builtIns: state.builtIns,
});

export interface ComponentSummary {
  name: string;
  /** The version each environment gives new messages. */
  environments: Record<string, string>;
  /** Every published version, newest first. */
  versions: string[];
}

export interface PublishResult {
  /** `<line>.<revision>` */
  version: string;
  line: number;
  hash: string;
  /** False when this bundle was already published: the environment was only pointed at it. */
  created: boolean;
  /** The publish opened a new line; messages rendered on older lines stay on them. */
  opened: boolean;
  environment: string;
  /** The version each environment gives new messages after the publish. */
  environments: Record<string, string>;
  /** Breaking changes: why a line was opened, or what was published into a line anyway. */
  warnings: string[];
}

/** What app-mcp last got back from an environment's refresh URL. */
export interface LastRefresh {
  at: string;
  ok: boolean;
  status?: number;
  error?: string;
}

export interface EnvironmentInfo {
  name: string;
  /** Bumped by every change to what the environment serves. */
  revision: number;
  /** The company's server endpoint app-mcp calls on each change (@app-mcp/sdk's refresh handler). */
  refreshUrl: string | null;
  lastRefresh: LastRefresh | null;
  /** Whether the end-user MCP offers the built-in render_form and render_chart. */
  builtIns: boolean;
}

/** A committed change to what an environment serves: versions, theme, instructions or workflows. */
export interface EnvironmentChange {
  workspaceId: string;
  environment: string;
  revision: number;
}

/**
 * Whether a workspace is in use, as far as the database knows: more than one member, or anything issued
 * or invited. What it published or saved is in its files (`Store.hasFiles`). `?1` is the workspace id.
 */
const WORKSPACE_USED = `((SELECT COUNT(*) FROM members WHERE workspace_id = ?1) > 1
  OR EXISTS (SELECT 1 FROM tokens WHERE workspace_id = ?1)
  OR EXISTS (SELECT 1 FROM invites WHERE workspace_id = ?1))`;

/** Whether the workspace (`?1`) has an admin besides the member `?2`. */
const OTHER_ADMINS = "EXISTS (SELECT 1 FROM members WHERE workspace_id = ?1 AND role = 'admin' AND user_id != ?2)";

/**
 * Hosts send the server instructions on every turn: the environment's instructions plus the workflows
 * without params must fit. Commands don't count; their steps go out only when someone runs them.
 */
function checkInstructions(instructions: string | null, workflows: Workflow[]): void {
  const length = serverInstructions(instructions, workflows)?.length ?? 0;
  if (length <= MAX_INSTRUCTIONS) return;
  const biggest = workflows
    .filter((w) => !w.params.length)
    .sort((a, b) => b.instructions.length - a.instructions.length)
    .slice(0, 3)
    .map((w) => `${w.name} (${w.instructions.length})`);
  throw new RegistryError(
    400,
    `The server instructions would be ${length} characters; hosts get at most ${MAX_INSTRUCTIONS}. Shorten the instructions or these workflows, or give them params so they become commands: ${biggest.join(", ") || "none"}`,
  );
}

/** SQLite's error for a duplicate key, in node:sqlite's and D1's messages alike. */
const isUniqueViolation = (error: unknown) => error instanceof Error && /UNIQUE constraint failed/i.test(error.message);

/**
 * All registry data access. Every query is scoped to a workspace. Writes that belong together run in
 * one atomic batch: D1 has no interactive transactions, so reads come first and the batch's statements
 * guard themselves where a concurrent write could interfere.
 */
export class Store {
  private readonly listeners = new Set<(change: EnvironmentChange) => void>();

  private readonly quotas?: Quotas;
  private readonly hosting?: StaticHosting;
  private readonly viewRuntime?: string;

  /**
   * Accounts and access live in `db`; what's published and served lives in `files`. Without `quotas`
   * (self-hosted) nothing is capped. With `hosting`, every line gets a public pointer views load.
   */
  constructor(
    private readonly db: Database,
    private readonly files: RegistryFiles,
    options: { quotas?: Quotas; hosting?: StaticHosting; viewRuntime?: string } = {},
  ) {
    this.quotas = options.quotas;
    this.hosting = options.hosting;
    this.viewRuntime = options.viewRuntime;
  }

  /** Refuses one more once the count from `sql` has reached the quota; `refusal` says why, given the limit. */
  private async withinQuota(quota: keyof Quotas, refusal: (max: number) => string, sql: string, ...params: unknown[]): Promise<void> {
    const max = this.quotas?.[quota];
    if (max === undefined) return;
    const count = Number((await this.db.get<{ n: number }>(sql, ...params))?.n ?? 0);
    if (count >= max) throw new RegistryError(403, `Quota reached: ${refusal(max)}`);
  }

  /** Calls `listener` after every committed change to what an environment serves. Returns an unsubscribe function. */
  onChange(listener: (change: EnvironmentChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // Workspaces and tokens

  /** A new workspace with its prod environment. Its public end-user MCP is on until an admin turns it off. */
  private async newWorkspace(name: string, slugFrom = name): Promise<{ id: string; statements: Statement[] }> {
    const id = randomUUID();
    const createdAt = now();
    const slug = await this.freeSlug(slugify(slugFrom) || "workspace");
    return {
      id,
      statements: [
        statement("INSERT INTO workspaces (id, name, slug, hosted, created_at) VALUES (?, ?, ?, 1, ?)", id, name, slug, createdAt),
        statement("INSERT INTO environments (workspace_id, name, created_at) VALUES (?, ?, ?)", id, DEFAULT_ENVIRONMENT, createdAt),
      ],
    };
  }

  /** The slug, or the first of slug-2, slug-3… nobody has. */
  private async freeSlug(base: string): Promise<string> {
    const taken = new Set(
      (await this.db.all<{ slug: string }>("SELECT slug FROM workspaces WHERE slug = ?1 OR slug LIKE ?1 || '-%'", base)).map((r) => r.slug),
    );
    if (!taken.has(base)) return base;
    for (let n = 2; ; n++) {
      const suffix = `-${n}`;
      const candidate = base.slice(0, 40 - suffix.length).replace(/-+$/, "") + suffix;
      if (!taken.has(candidate)) return candidate;
    }
  }

  async createWorkspace(name: string): Promise<string> {
    const { id, statements } = await this.newWorkspace(name);
    await this.db.batch(statements);
    return id;
  }

  async countWorkspaces(): Promise<number> {
    return Number((await this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM workspaces"))!.n);
  }

  workspace(workspaceId: string): Promise<WorkspaceInfo | undefined> {
    return this.db.get("SELECT id, name, slug FROM workspaces WHERE id = ?", workspaceId);
  }

  /** The workspace whose end-user MCP is at /w/<slug>/…, and whether the registry serves it publicly. */
  async workspaceBySlug(slug: string): Promise<(WorkspaceInfo & { hosted: boolean }) | undefined> {
    const row = await this.db.get<WorkspaceInfo & { hosted: number }>("SELECT id, name, slug, hosted FROM workspaces WHERE slug = ?", slug);
    return row && { ...row, hosted: Boolean(row.hosted) };
  }

  /** The workspace, if the registry hosts its end-user MCP. */
  hostedWorkspace(workspaceId: string): Promise<WorkspaceInfo | undefined> {
    return this.db.get("SELECT id, name, slug FROM workspaces WHERE id = ? AND hosted = 1", workspaceId);
  }

  async isHosted(workspaceId: string): Promise<boolean> {
    return Boolean(await this.hostedWorkspace(workspaceId));
  }

  async renameWorkspace(workspaceId: string, name: string): Promise<void> {
    await this.db.run("UPDATE workspaces SET name = ? WHERE id = ?", name, workspaceId);
  }

  /** Moves the end-user MCP to /w/<slug>/…: connectors and servers on the old address stop working. */
  async setWorkspaceSlug(workspaceId: string, slug: string): Promise<void> {
    const valid = WorkspaceSlug.safeParse(slug);
    if (!valid.success) throw new RegistryError(400, `Invalid address "${slug}": ${valid.error.issues[0]!.message}.`);
    try {
      await this.db.run("UPDATE workspaces SET slug = ? WHERE id = ?", slug, workspaceId);
    } catch (error) {
      if (isUniqueViolation(error)) throw new RegistryError(409, `Another workspace already uses "${slug}".`);
      throw error;
    }
  }

  async setHosted(workspaceId: string, hosted: boolean): Promise<void> {
    await this.db.run("UPDATE workspaces SET hosted = ? WHERE id = ?", hosted ? 1 : 0, workspaceId);
  }

  // Branding: how the end-user MCP presents itself to hosts. Hosted servers are built per request, so
  // a change shows on the next connection; nothing to re-list.

  async branding(workspaceId: string): Promise<WorkspaceBranding> {
    const row = await this.db.get<{
      title: string | null;
      description: string | null;
      website_url: string | null;
      icon_type: IconType | null;
      icon_hash: string | null;
    }>("SELECT title, description, website_url, icon_type, icon_hash FROM workspaces WHERE id = ?", workspaceId);
    return {
      ...(row?.title ? { title: row.title } : {}),
      ...(row?.description ? { description: row.description } : {}),
      ...(row?.website_url ? { websiteUrl: row.website_url } : {}),
      icon: row?.icon_type && row.icon_hash ? { type: row.icon_type, hash: row.icon_hash } : null,
    };
  }

  /** Replaces title, description and website; unset ones are cleared. The icon stays. */
  async setBranding(workspaceId: string, branding: Branding): Promise<void> {
    await this.db.run(
      "UPDATE workspaces SET title = ?, description = ?, website_url = ? WHERE id = ?",
      branding.title ?? null,
      branding.description ?? null,
      branding.websiteUrl ?? null,
      workspaceId,
    );
  }

  /** Sets (PNG, JPEG, WebP or SVG, up to MAX_ICON_BYTES) or clears (null) the connector icon. */
  async setIcon(workspaceId: string, bytes: Uint8Array | null): Promise<void> {
    if (!bytes) {
      await this.db.run("UPDATE workspaces SET icon = NULL, icon_type = NULL, icon_hash = NULL WHERE id = ?", workspaceId);
      return;
    }
    if (bytes.byteLength > MAX_ICON_BYTES) throw new RegistryError(413, `The icon is over ${MAX_ICON_BYTES / 1000} KB`);
    const type = sniffIcon(bytes);
    if (!type) throw new RegistryError(400, "The icon must be a PNG, JPEG, WebP or SVG image");
    const data = Buffer.from(bytes);
    const hash = createHash("sha256").update(data).digest("hex").slice(0, 16);
    await this.db.run(
      "UPDATE workspaces SET icon = ?, icon_type = ?, icon_hash = ? WHERE id = ?",
      data.toString("base64"),
      type,
      hash,
      workspaceId,
    );
  }

  async icon(workspaceId: string): Promise<{ type: IconType; hash: string; bytes: Uint8Array } | undefined> {
    const row = await this.db.get<{ icon: string | null; icon_type: IconType | null; icon_hash: string | null }>(
      "SELECT icon, icon_type, icon_hash FROM workspaces WHERE id = ?",
      workspaceId,
    );
    if (!row?.icon || !row.icon_type || !row.icon_hash) return undefined;
    return { type: row.icon_type, hash: row.icon_hash, bytes: new Uint8Array(Buffer.from(row.icon, "base64")) };
  }

  /** A token row; without `token` it has no secret yet (see revealToken). */
  private async insertToken(workspaceId: string, scope: Scope, name: string, environments?: string[], token?: string): Promise<string> {
    for (const environment of environments ?? []) await this.requireEnvironment(workspaceId, environment);
    await this.withinQuota(
      "tokens",
      (max) => `a workspace has at most ${max} tokens. Revoke unused ones first.`,
      "SELECT COUNT(*) AS n FROM tokens WHERE workspace_id = ?",
      workspaceId,
    );
    const id = randomUUID();
    await this.db.run(
      "INSERT INTO tokens (id, workspace_id, name, scope, environments, hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id,
      workspaceId,
      name,
      scope,
      environments ? JSON.stringify(environments) : null,
      token ? sha256(token) : null,
      now(),
    );
    return id;
  }

  /** Returns the plaintext token once; only its hash is stored. `environments` limits a publish token. */
  async createToken(workspaceId: string, scope: Scope, name: string, environments?: string[]): Promise<string> {
    const token = newSecret(scope);
    await this.insertToken(workspaceId, scope, name, environments, token);
    return token;
  }

  /** A token with no secret yet, for chat: the secret is made only when an admin reveals it in the view. Returns its id. */
  addToken(workspaceId: string, scope: Scope, name: string, environments?: string[]): Promise<string> {
    return this.insertToken(workspaceId, scope, name, environments);
  }

  /**
   * Makes a token's secret and returns it, once; only its hash is stored. A token is revealed once: after
   * that only `rotate` makes a new secret, and the old one stops working.
   */
  async revealToken(workspaceId: string, id: string, { rotate = false } = {}): Promise<string> {
    const scope = await this.db.get<{ scope: Scope }>("SELECT scope FROM tokens WHERE workspace_id = ? AND id = ?", workspaceId, id);
    if (!scope) throw new RegistryError(404, "No such token");
    const token = newSecret(scope.scope);
    // One conditional update, so two reveals of the same token can't both get a secret.
    const { changes } = await this.db.run(
      `UPDATE tokens SET hash = ? WHERE workspace_id = ? AND id = ?${rotate ? "" : " AND hash IS NULL"}`,
      sha256(token),
      workspaceId,
      id,
    );
    if (!changes) throw new RegistryError(409, "This token was already revealed. Rotate it to get a new secret.");
    return token;
  }

  async listTokens(workspaceId: string): Promise<TokenSummary[]> {
    const rows = await this.db.all<{
      id: string;
      name: string;
      scope: Scope;
      environments: string | null;
      created_at: string;
      revealed: number;
    }>(
      "SELECT id, name, scope, environments, created_at, hash IS NOT NULL AS revealed FROM tokens WHERE workspace_id = ? ORDER BY created_at",
      workspaceId,
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      scope: r.scope,
      environments: r.environments ? (JSON.parse(r.environments) as string[]) : null,
      createdAt: r.created_at,
      revealed: Boolean(r.revealed),
    }));
  }

  /** Servers and CI using the token get 401 from their next request. */
  async revokeToken(workspaceId: string, id: string): Promise<void> {
    const { changes } = await this.db.run("DELETE FROM tokens WHERE workspace_id = ? AND id = ?", workspaceId, id);
    if (!changes) throw new RegistryError(404, "No such token");
  }

  async resolveToken(token: string): Promise<TokenInfo | undefined> {
    const row = await this.db.get<{ id: string; workspace_id: string; scope: Scope; environments: string | null }>(
      "SELECT id, workspace_id, scope, environments FROM tokens WHERE hash = ?",
      sha256(token),
    );
    return (
      row && {
        id: row.id,
        workspaceId: row.workspace_id,
        scope: row.scope,
        environments: row.environments ? (JSON.parse(row.environments) as string[]) : null,
      }
    );
  }

  // Person tokens: `app-mcp login`. They name a person, not a workspace; each request names the workspace.

  /** A person token with no secret yet: the CLI's one-time code names it, and revealPersonToken makes its secret. */
  async addPersonToken(userId: string, name: string): Promise<string> {
    const id = randomUUID();
    await this.db.run("INSERT INTO person_tokens (id, user_id, name, created_at) VALUES (?, ?, ?, ?)", id, userId, name, now());
    return id;
  }

  /** Makes a person token's secret and returns it, once. */
  async revealPersonToken(id: string): Promise<string> {
    const token = `gnu_person_${randomBytes(24).toString("base64url")}`;
    const { changes } = await this.db.run("UPDATE person_tokens SET hash = ? WHERE id = ? AND hash IS NULL", sha256(token), id);
    if (!changes) throw new RegistryError(409, "This sign-in was already used.");
    return token;
  }

  async revokePersonToken(id: string): Promise<void> {
    await this.db.run("DELETE FROM person_tokens WHERE id = ?", id);
  }

  /** Who a person token signs in, if it is one. */
  async resolvePersonToken(token: string): Promise<{ id: string; userId: string } | undefined> {
    const row = await this.db.get<{ id: string; user_id: string }>("SELECT id, user_id FROM person_tokens WHERE hash = ?", sha256(token));
    return row && { id: row.id, userId: row.user_id };
  }

  // Environments

  /** The workspace's environments, prod first. */
  async listEnvironments(workspaceId: string): Promise<string[]> {
    const rows = await this.db.all<{ name: string }>(
      "SELECT name FROM environments WHERE workspace_id = ? ORDER BY name != ?, name",
      workspaceId,
      DEFAULT_ENVIRONMENT,
    );
    return rows.map((r) => r.name);
  }

  async hasEnvironment(workspaceId: string, name: string): Promise<boolean> {
    return Boolean(await this.db.get("SELECT 1 FROM environments WHERE workspace_id = ? AND name = ?", workspaceId, name));
  }

  /** Environments are created explicitly, so a typo fails instead of creating one. */
  async requireEnvironment(workspaceId: string, name: string): Promise<void> {
    if (!(await this.hasEnvironment(workspaceId, name)))
      throw new RegistryError(404, `Environment "${name}" doesn't exist. Create it with: app-mcp env add ${name}`);
  }

  async createEnvironment(workspaceId: string, name: string): Promise<void> {
    await this.withinQuota(
      "environments",
      (max) => `a workspace has at most ${max} environments. Delete one first.`,
      "SELECT COUNT(*) AS n FROM environments WHERE workspace_id = ?",
      workspaceId,
    );
    const { changes } = await this.db.run(
      "INSERT INTO environments (workspace_id, name, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
      workspaceId,
      name,
      now(),
    );
    if (!changes) throw new RegistryError(409, `Environment "${name}" already exists`);
  }

  async environment(workspaceId: string, name: string): Promise<EnvironmentInfo | undefined> {
    const [row, state] = await Promise.all([
      this.db.get<EnvironmentRow>(`SELECT ${ENVIRONMENT_COLUMNS} FROM environments WHERE workspace_id = ? AND name = ?`, workspaceId, name),
      this.served(workspaceId, name),
    ]);
    return row && environmentInfo(row, state);
  }

  /** The workspace's environments with their refresh settings, prod first. */
  async listEnvironmentInfo(workspaceId: string): Promise<EnvironmentInfo[]> {
    const rows = await this.db.all<EnvironmentRow>(
      `SELECT ${ENVIRONMENT_COLUMNS} FROM environments WHERE workspace_id = ? ORDER BY name != ?, name`,
      workspaceId,
      DEFAULT_ENVIRONMENT,
    );
    const states = await Promise.all(rows.map((row) => this.served(workspaceId, row.name)));
    return rows.map((row, i) => environmentInfo(row, states[i]!));
  }

  /** Sets or clears (null) the URL app-mcp calls when what the environment serves changes. */
  async setRefreshUrl(workspaceId: string, name: string, url: string | null): Promise<void> {
    await this.requireEnvironment(workspaceId, name);
    await this.db.run(
      "UPDATE environments SET refresh_url = ?, last_refresh = NULL WHERE workspace_id = ? AND name = ?",
      url,
      workspaceId,
      name,
    );
  }

  /** Turns the built-in render_form and render_chart on or off in an environment's end-user MCP. */
  async setBuiltIns(workspaceId: string, name: string, enabled: boolean): Promise<void> {
    await this.requireEnvironment(workspaceId, name);
    await this.edit(workspaceId, name, (state) => {
      state.builtIns = enabled;
    });
  }

  async setLastRefresh(workspaceId: string, name: string, result: LastRefresh): Promise<void> {
    await this.db.run(
      "UPDATE environments SET last_refresh = ? WHERE workspace_id = ? AND name = ?",
      JSON.stringify(result),
      workspaceId,
      name,
    );
  }

  /** Deletes an environment with what it serves: its catalog and the pointers of its lines. Published versions stay. */
  async deleteEnvironment(workspaceId: string, name: string): Promise<void> {
    if (name === DEFAULT_ENVIRONMENT) throw new RegistryError(400, `${DEFAULT_ENVIRONMENT} can't be deleted`);
    await this.requireEnvironment(workspaceId, name);
    const state = await this.served(workspaceId, name);
    await this.db.run("DELETE FROM environments WHERE workspace_id = ? AND name = ?", workspaceId, name);
    await this.files.delete(environmentKey(workspaceId, name));
    if (this.hosting)
      for (const [component, { lines }] of Object.entries(state.components))
        for (const line of Object.keys(lines)) await this.hosting.store.delete(pointerKey(workspaceId, name, component, Number(line)));
    await this.hosting?.store.delete(pointerKey(workspaceId, name, VIEW_POINTER.name, VIEW_POINTER.line));
  }

  /** Whether the workspace published or saved anything. */
  private async hasFiles(workspaceId: string): Promise<boolean> {
    return (await this.files.list(`w/${workspaceId}/`)).length > 0;
  }

  // Members (people managing a workspace through the registry MCP)

  /**
   * Without a workspace: the person's active one, the one they joined or switched to last, so an accepted
   * invite or a new workspace wins.
   */
  async membership(userId: string, workspaceId?: string): Promise<Membership | undefined> {
    // A deleted active environment falls back to prod.
    const select = `SELECT m.workspace_id, m.role, e.name AS environment FROM members m
      LEFT JOIN environments e ON e.workspace_id = m.workspace_id AND e.name = m.environment WHERE m.user_id = ?`;
    type Row = { workspace_id: string; role: Role; environment: string | null };
    const row = workspaceId
      ? await this.db.get<Row>(`${select} AND m.workspace_id = ?`, userId, workspaceId)
      : await this.db.get<Row>(`${select} ORDER BY ${ACTIVE_FIRST} LIMIT 1`, userId);
    return row && { workspaceId: row.workspace_id, userId, role: row.role, environment: row.environment ?? DEFAULT_ENVIRONMENT };
  }

  /** A signed-in person's account, as better-auth keeps it. */
  async user(userId: string): Promise<SignedInUser | undefined> {
    const row = await this.db.get<{ id: string; email: string; emailVerified: number; name: string | null }>(
      'SELECT id, email, "emailVerified", name FROM "user" WHERE id = ?',
      userId,
    );
    return row && { id: row.id, email: row.email, emailVerified: Boolean(row.emailVerified), name: row.name ?? undefined };
  }

  /** Every workspace the person is in, the active one first. */
  async listWorkspaces(userId: string): Promise<WorkspaceSummary[]> {
    const rows = await this.db.all<{ id: string; name: string; slug: string; role: Role }>(
      `SELECT w.id, w.name, w.slug, m.role FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? ORDER BY ${ACTIVE_FIRST}`,
      userId,
    );
    return rows.map((row, i) => ({ ...row, active: i === 0 }));
  }

  /** Makes one of the person's workspaces the active one. */
  async switchWorkspace(userId: string, workspaceId: string): Promise<Membership> {
    const { changes } = await this.db.run(
      `UPDATE members SET active_rank = ${nextRank("?1")} WHERE workspace_id = ?2 AND user_id = ?1`,
      userId,
      workspaceId,
    );
    if (!changes) throw new RegistryError(404, "You aren't a member of that workspace.");
    return (await this.membership(userId, workspaceId))!;
  }

  /**
   * A new workspace the person makes for themselves, with them as its admin; it becomes their active one.
   * Hosted only (a self-hosted registry has one workspace), and the sign-up gate decides who may.
   */
  async createOwnWorkspace(user: SignedInUser, name: string, options: MembershipOptions): Promise<Membership> {
    if (options.mode !== "hosted") throw new RegistryError(403, "This registry has a single workspace.");
    if (!passesSignUpGate(user, options))
      throw new RegistryError(403, `${user.email} may not create workspaces here. Ask an admin to invite you to theirs.`);
    await this.withinQuota(
      "workspacesPerPerson",
      (max) => `you can admin at most ${max} workspaces.`,
      "SELECT COUNT(*) AS n FROM members WHERE user_id = ? AND role = 'admin'",
      user.id,
    );
    const workspace = await this.newWorkspace(name);
    await this.db.batch([...workspace.statements, this.memberStatement(workspace.id, user.id, "admin")]);
    return (await this.membership(user.id, workspace.id))!;
  }

  async setActiveEnvironment(workspaceId: string, userId: string, environment: string): Promise<void> {
    await this.requireEnvironment(workspaceId, environment);
    await this.db.run("UPDATE members SET environment = ? WHERE workspace_id = ? AND user_id = ?", environment, workspaceId, userId);
  }

  /** Joins (or changes the role in) a workspace; a new membership becomes the active one. */
  private memberStatement(workspaceId: string, userId: string, role: Role): Statement {
    return statement(
      `INSERT INTO members (workspace_id, user_id, role, created_at, active_rank) VALUES (?1, ?2, ?3, ?4, ${nextRank("?2")})
       ON CONFLICT DO UPDATE SET role = excluded.role`,
      workspaceId,
      userId,
      role,
      now(),
    );
  }

  async addMember(workspaceId: string, userId: string, role: Role): Promise<void> {
    await this.db.batch([this.memberStatement(workspaceId, userId, role)]);
  }

  /** Members with the name and email they signed in with; invites still waiting for a first sign-in. */
  async listMembers(workspaceId: string): Promise<{ members: MemberSummary[]; invites: InviteSummary[] }> {
    const [members, invites] = await Promise.all([
      this.db.all<{ user_id: string; role: Role; name: string | null; email: string | null }>(
        "SELECT m.user_id, m.role, u.name, u.email FROM members m LEFT JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? ORDER BY m.created_at",
        workspaceId,
      ),
      this.db.all<InviteSummary>("SELECT email, role FROM invites WHERE workspace_id = ? ORDER BY created_at", workspaceId),
    ]);
    return { members: members.map((m) => ({ userId: m.user_id, name: m.name, email: m.email, role: m.role })), invites };
  }

  /** The member who signed in with this email. */
  async memberByEmail(workspaceId: string, email: string): Promise<MemberSummary> {
    const { members } = await this.listMembers(workspaceId);
    const member = members.find((m) => m.email?.toLowerCase() === email.toLowerCase());
    if (!member) throw new RegistryError(404, `${email} isn't a member. Pending invites are cancelled instead.`);
    return member;
  }

  /** Changes a member's role. The workspace always keeps an admin. */
  async setRole(workspaceId: string, userId: string, role: Role): Promise<void> {
    const { changes } = await this.db.run(
      `UPDATE members SET role = ?3 WHERE workspace_id = ?1 AND user_id = ?2 AND (?3 = 'admin' OR ${OTHER_ADMINS})`,
      workspaceId,
      userId,
      role,
    );
    if (!changes) await this.lastAdminOrMissing(workspaceId, userId);
  }

  /** Removes a member: their connector gets 403 from its next request. The workspace always keeps an admin. */
  async removeMember(workspaceId: string, userId: string): Promise<void> {
    const { changes } = await this.db.run(
      `DELETE FROM members WHERE workspace_id = ?1 AND user_id = ?2 AND (role != 'admin' OR ${OTHER_ADMINS})`,
      workspaceId,
      userId,
    );
    if (!changes) await this.lastAdminOrMissing(workspaceId, userId);
  }

  /** Why a guarded member change changed nothing. */
  private async lastAdminOrMissing(workspaceId: string, userId: string): Promise<never> {
    const exists = await this.db.get("SELECT 1 FROM members WHERE workspace_id = ? AND user_id = ?", workspaceId, userId);
    throw exists
      ? new RegistryError(409, "That's the workspace's only admin. Make someone else admin first.")
      : new RegistryError(404, "No such member");
  }

  async cancelInvite(workspaceId: string, email: string): Promise<void> {
    const { changes } = await this.db.run("DELETE FROM invites WHERE workspace_id = ? AND email = ?", workspaceId, email.toLowerCase());
    if (!changes) throw new RegistryError(404, `No pending invite for ${email}`);
  }

  async invite(workspaceId: string, email: string, role: Role): Promise<void> {
    await this.withinQuota(
      "pendingInvites",
      (max) => `a workspace has at most ${max} pending invites. Cancel some first.`,
      "SELECT COUNT(*) AS n FROM invites WHERE workspace_id = ? AND email != ?",
      workspaceId,
      email.toLowerCase(),
    );
    await this.db.run(
      "INSERT INTO invites (workspace_id, email, role, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET role = excluded.role",
      workspaceId,
      email.toLowerCase(),
      role,
      now(),
    );
  }

  /**
   * Deletes a workspace nobody used: one member, no tokens or invites (the caller checked its files). Each
   * statement re-checks, so a workspace someone starts using meanwhile stays.
   */
  private deleteIfUnused(workspaceId: string): Statement[] {
    return ["members", "environments"]
      .map((table) => statement(`DELETE FROM ${table} WHERE workspace_id = ?1 AND NOT ${WORKSPACE_USED}`, workspaceId))
      .concat(statement(`DELETE FROM workspaces WHERE id = ?1 AND NOT ${WORKSPACE_USED}`, workspaceId));
  }

  /**
   * Finds or creates the signed-in person's membership:
   * pending invite → existing membership → sign-up gate → self-hosted single workspace → (hosted) a new personal workspace.
   * With `allowedEmails` set, only listed verified emails (or `@domain` entries) get past the gate; the rest get no
   * membership until someone invites them.
   */
  async resolveMembership(user: SignedInUser, options: MembershipOptions): Promise<Membership | undefined> {
    // Invites and admin emails grant access by email, so only a verified email (GitHub, Google,
    // company IdP) may claim them. Unverified password sign-ups never match.
    const email = user.emailVerified ? user.email.toLowerCase() : undefined;
    const invite = email
      ? await this.db.get<{ workspace_id: string; role: Role }>(
          "SELECT workspace_id, role FROM invites WHERE email = ? ORDER BY created_at LIMIT 1",
          email,
        )
      : undefined;
    // An invite wins even for people who already have a workspace, e.g. one made at an earlier sign-in.
    // That personal workspace goes if it was their only one and they never used it.
    if (invite && email) {
      const previous = await this.listWorkspaces(user.id);
      const candidate = previous.length === 1 && previous[0]!.id !== invite.workspace_id ? previous[0]!.id : undefined;
      const unused = candidate && !(await this.hasFiles(candidate)) ? candidate : undefined;
      await this.db.batch([
        this.memberStatement(invite.workspace_id, user.id, invite.role),
        statement("DELETE FROM invites WHERE workspace_id = ? AND email = ?", invite.workspace_id, email),
        ...(unused ? this.deleteIfUnused(unused) : []),
      ]);
      return this.membership(user.id, invite.workspace_id);
    }

    const existing = await this.membership(user.id);
    if (existing) return existing;

    if (!passesSignUpGate(user, options)) return undefined;

    if (options.mode === "self-hosted") {
      const workspace = await this.db.get<{ id: string }>("SELECT id FROM workspaces ORDER BY created_at LIMIT 1");
      if (!workspace) return undefined;
      const hasAdmin = await this.db.get("SELECT 1 FROM members WHERE workspace_id = ? AND role = 'admin'", workspace.id);
      // Whoever can sign in through the company IdP may manage. Admins: the listed (verified) emails;
      // only when no list is configured, the first person to sign in.
      const listed = email !== undefined && options.adminEmails.includes(email);
      const firstPerson = !hasAdmin && options.adminEmails.length === 0;
      const role: Role = listed || firstPerson ? "admin" : "member";
      await this.addMember(workspace.id, user.id, role);
      return this.membership(user.id, workspace.id);
    }

    // The address reads as the person: /w/jakub/mcp rather than /w/jakubs-workspace/mcp.
    const workspace = await this.newWorkspace(`${user.name || user.email}'s workspace`, user.name || user.email.split("@")[0]!);
    await this.db.batch([...workspace.statements, this.memberStatement(workspace.id, user.id, "admin")]);
    return this.membership(user.id, workspace.id);
  }

  // What an environment serves: one file, read whole and changed with a conditional write.

  /** Everything the environment serves, every line of every component included. Empty until something is saved. */
  async served(workspaceId: string, environment: string): Promise<EnvironmentFile> {
    return (await readJson<EnvironmentFile>(this.files, environmentKey(workspaceId, environment))) ?? emptyEnvironment();
  }

  /**
   * Changes what an environment serves and bumps its revision in the same write, then tells listeners.
   * `mutate` edits the state in place; when it changes nothing, nothing is written.
   */
  private async edit<R>(workspaceId: string, environment: string, mutate: (state: EnvironmentFile) => R | Promise<R>): Promise<R> {
    let revision: number | undefined;
    const result = await update<EnvironmentFile, R>(this.files, environmentKey(workspaceId, environment), async (current) => {
      const state = current ?? emptyEnvironment();
      const before = JSON.stringify(state);
      const result = await mutate(state);
      if (JSON.stringify(state) === before) {
        revision = undefined;
        return { result };
      }
      revision = ++state.revision;
      return { next: state, result };
    });
    if (revision !== undefined) for (const listener of this.listeners) listener({ workspaceId, environment, revision });
    return result;
  }

  // Workflows: per environment, live in that environment on save.

  async listWorkflows(workspaceId: string, environment: string): Promise<Workflow[]> {
    return (await this.served(workspaceId, environment)).workflows;
  }

  async getWorkflow(workspaceId: string, environment: string, name: string): Promise<Workflow | undefined> {
    return (await this.listWorkflows(workspaceId, environment)).find((w) => w.name === name);
  }

  /** Creates or replaces a workflow. Returns true when it replaced an existing one. */
  async saveWorkflow(workspaceId: string, environment: string, workflow: Workflow): Promise<boolean> {
    await this.requireEnvironment(workspaceId, environment);
    return this.edit(workspaceId, environment, (state) => {
      const others = state.workflows.filter((w) => w.name !== workflow.name);
      const existed = others.length !== state.workflows.length;
      if (!existed && this.quotas && others.length >= this.quotas.workflows)
        throw new RegistryError(403, `Quota reached: an environment has at most ${this.quotas.workflows} workflows. Delete some first.`);
      checkInstructions(state.instructions, [...others, workflow]);
      state.workflows = [...others, workflow].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return existed;
    });
  }

  async deleteWorkflow(workspaceId: string, environment: string, name: string): Promise<void> {
    await this.edit(workspaceId, environment, (state) => {
      if (!state.workflows.some((w) => w.name === name)) throw new RegistryError(404, `Workflow "${name}" not found in ${environment}`);
      state.workflows = state.workflows.filter((w) => w.name !== name);
    });
  }

  // Theme: per environment.

  async getTheme(workspaceId: string, environment: string): Promise<Theme | null> {
    return (await this.served(workspaceId, environment)).theme;
  }

  async setTheme(workspaceId: string, environment: string, theme: Theme | null): Promise<void> {
    await this.requireEnvironment(workspaceId, environment);
    await this.edit(workspaceId, environment, (state) => {
      state.theme = theme;
    });
  }

  // Instructions: per environment, what its MCP helps with. Hosts get them with the workflows added.

  async getInstructions(workspaceId: string, environment: string): Promise<string | null> {
    return (await this.served(workspaceId, environment)).instructions;
  }

  /** Replaces the environment's instructions; null or blank clears them. */
  async setInstructions(workspaceId: string, environment: string, instructions: string | null): Promise<void> {
    await this.requireEnvironment(workspaceId, environment);
    const text = instructions?.trim() || null;
    await this.edit(workspaceId, environment, (state) => {
      checkInstructions(text, state.workflows);
      state.instructions = text;
    });
  }

  // Components: an append-only log of versions per component; environments point each line at one of them.

  private async log(workspaceId: string, name: string): Promise<LogRecord[]> {
    return (await readJson<ComponentLog>(this.files, logKey(workspaceId, name)))?.records ?? [];
  }

  private async componentNames(workspaceId: string): Promise<string[]> {
    const prefix = `w/${workspaceId}/components/`;
    return (await this.files.list(prefix)).map((key) => key.slice(prefix.length, -".json".length));
  }

  /** Refuses a new version once the workspace is at its caps. */
  private async publishQuotas(workspaceId: string, isNew: boolean): Promise<void> {
    if (!this.quotas) return;
    const names = await this.componentNames(workspaceId);
    if (isNew && names.length >= this.quotas.components)
      throw new RegistryError(403, `Quota reached: a workspace has at most ${this.quotas.components} components.`);
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const logs = await Promise.all(names.map((other) => this.log(workspaceId, other)));
    if (logs.flat().filter((record) => record.at > since).length >= this.quotas.versionsPerDay)
      throw new RegistryError(
        403,
        `Quota reached: a workspace publishes at most ${this.quotas.versionsPerDay} new versions in 24 hours. Try again later.`,
      );
  }

  /**
   * Publishes a bundle and points the environment at it. The registry picks the version:
   * - the same bundle and manifest as a published version: that version again, so CI jobs can be re-run;
   * - compatible with the line the environment serves (else with the newest line): that line's next revision,
   *   which every message rendered on the line then shows;
   * - breaking (`lineBreaks`): revision 1 of a new line. Messages rendered on older lines stay on them.
   *
   * `line` publishes to that line whatever the change (a fix for an older line) and leaves the line new
   * messages use alone; `newLine` opens a line whatever the change.
   */
  async publish(
    workspaceId: string,
    published: ComponentManifest,
    page: string | undefined,
    environment: string = DEFAULT_ENVIRONMENT,
    options: PublishOptions = {},
  ): Promise<PublishResult> {
    await this.requireEnvironment(workspaceId, environment);
    // `part` names files next to the manifest on the publisher's disk: here they are asset keys, kept on the record.
    const { part: _files, ...manifest } = published;
    const { name } = manifest;
    const files = options.part;
    if (isTool(manifest) && page === undefined) throw new RegistryError(400, `${name} has its own tool, so it needs its HTML page`);
    if (isPart(manifest) && !files) throw new RegistryError(400, `${name} is a part, so it needs its part module`);
    if (isPart(manifest) && !(this.hosting && this.viewRuntime))
      throw new RegistryError(400, "This registry can't serve parts: it has no static hosting for their files");
    // What a re-publish is compared with: what was built, before scripts and styles move out.
    const built = isPart(manifest) ? [page ?? "", files!.js, files!.css ?? ""].join("\0") : page!;
    const sourceHash = sha256(built).slice(0, 16);

    let html: string | undefined;
    let resourceMeta: Record<string, unknown> | undefined;
    if (isTool(manifest)) {
      const resource = this.hosting ? await externalize(page!, this.hosting) : { html: page! };
      if (new TextEncoder().encode(resource.html).byteLength > MAX_BUNDLE_BYTES)
        throw new RegistryError(
          413,
          this.hosting
            ? `HTML shell exceeds ${MAX_BUNDLE_BYTES} bytes; move large inline markup into scripts or styles`
            : `Bundle exceeds ${MAX_BUNDLE_BYTES} bytes`,
        );
      html = resource.html;
      resourceMeta = componentMetadata(manifest.csp, resource._meta);
    }
    let part: PartKeys | undefined;
    if (isPart(manifest)) {
      const css = files!.css === undefined ? undefined : await putPartFile(this.hosting!, files!.css, "css");
      part = { js: await putPartFile(this.hosting!, files!.js, "js"), ...(css ? { css } : {}) };
    }
    // A component that is only a part has no page: its hash is of its files.
    const hash = html === undefined ? sha256(JSON.stringify(part)).slice(0, 16) : bundleHash(html, resourceMeta);
    const json = JSON.stringify(manifest);
    const serving = (await this.served(workspaceId, environment)).components[name]?.current ?? undefined;

    let created = false;
    let opened = false;
    let warnings: string[] = [];
    const record = await update<ComponentLog, LogRecord>(this.files, logKey(workspaceId, name), async (log) => {
      const records = log?.records ?? [];
      const lineOf = (r: LogRecord) => parseVersion(r.version).line;
      const newestOf = (line: number) => records.filter((r) => lineOf(r) === line).at(-1);
      const newestLine = Math.max(0, ...records.map(lineOf));
      created = opened = false;
      warnings = [];
      if (options.line !== undefined && !newestOf(options.line))
        throw new RegistryError(404, `${name} has no line ${options.line}. Its newest line is ${newestLine || "not published yet"}.`);

      if (!options.newLine) {
        const same = [...records]
          .reverse()
          .find(
            (r) =>
              r.sourceHash === sourceHash &&
              JSON.stringify(r.manifest) === json &&
              (options.line === undefined || lineOf(r) === options.line),
          );
        if (same) return { result: same };
      }

      let line: number | undefined;
      if (options.newLine) line = newestLine + 1;
      else if (options.line !== undefined) {
        line = options.line;
        warnings = lineBreaks(newestOf(line)!.manifest, manifest).map((issue) => `${issue} (published to line ${line} anyway)`);
      } else {
        // The line this environment serves first: a fix for it stays on it even after another environment moved on.
        for (const candidate of new Set([serving, newestLine || undefined])) {
          const newest = candidate === undefined ? undefined : newestOf(candidate);
          if (!newest) continue;
          const issues = lineBreaks(newest.manifest, manifest);
          if (!issues.length) {
            line = candidate;
            break;
          }
          if (!warnings.length) warnings = issues.map((issue) => `${issue} (against ${newest.version})`);
        }
        if (line === undefined) line = newestLine + 1;
        else warnings = [];
      }
      opened = newestLine > 0 && line > newestLine;
      created = true;
      await this.publishQuotas(workspaceId, records.length === 0);

      const revision = (newestOf(line) ? parseVersion(newestOf(line)!.version).revision : 0) + 1;
      const next: LogRecord = { version: `${line}.${revision}`, hash, sourceHash, manifest, ...(part ? { part } : {}), at: now() };
      // The bundle is in place before the log names it, and the log before any environment points at it.
      if (html !== undefined)
        await this.files.put(bundleKey(workspaceId, hash), JSON.stringify({ html, ...(resourceMeta ? { _meta: resourceMeta } : {}) }));
      return { next: { records: [...records, next] }, result: next };
    });
    return this.serve(workspaceId, name, environment, record, { created, opened, warnings, moveCurrent: options.line === undefined });
  }

  /**
   * Points a line of the environment at a version, then its public pointer. Publishing what the
   * environment already serves changes nothing but still rewrites the pointer, so a publish whose last
   * step failed is finished by running it again.
   */
  private async serve(
    workspaceId: string,
    name: string,
    environment: string,
    record: LogRecord,
    result: { created: boolean; opened: boolean; warnings: string[]; moveCurrent: boolean },
  ): Promise<PublishResult> {
    const { line } = parseVersion(record.version);
    await this.edit(workspaceId, environment, (state) => {
      const entry = (state.components[name] ??= { current: null, lines: {} });
      entry.lines[line] = {
        version: record.version,
        hash: record.hash,
        manifest: record.manifest,
        ...(record.part ? { part: record.part } : {}),
      };
      if (result.moveCurrent || entry.current === null) entry.current = line;
    });
    if (this.hosting && isTool(record.manifest)) {
      const bundle = await this.resource(workspaceId, record.hash);
      if (!bundle) throw new RegistryError(500, `The bundle of ${name}@${record.version} is missing`);
      await writePointer(this.hosting, pointerKey(workspaceId, environment, name, line), bundle.html);
    }
    await this.pointView(workspaceId, environment);
    return {
      version: record.version,
      line,
      hash: record.hash,
      created: result.created,
      opened: result.opened,
      environment,
      environments: await this.servedVersions(workspaceId, name),
      warnings: result.warnings,
    };
  }

  /**
   * Points the environment's `render_view` page at the parts it serves now. The page is one pointer, so
   * every view, in new messages and old ones, loads the current parts within the pointer's max age.
   */
  private async pointView(workspaceId: string, environment: string): Promise<void> {
    const hosting = this.hosting;
    if (!hosting || !this.viewRuntime) return;
    const parts = servedParts(await this.served(workspaceId, environment));
    const key = pointerKey(workspaceId, environment, VIEW_POINTER.name, VIEW_POINTER.line);
    if (!Object.keys(parts).length) return hosting.store.delete(key);
    const { html } = viewDocument({
      shared: assetURL(hosting, viewRuntimeKey(this.viewRuntime, "")),
      parts: Object.fromEntries(
        Object.entries(parts).map(([name, part]) => [
          name,
          { js: assetURL(hosting, part.js), ...(part.css ? { css: assetURL(hosting, part.css) } : {}) },
        ]),
      ),
    });
    await writePointer(hosting, key, html);
  }

  /** The version of the component each environment gives new messages, prod first. */
  private async servedVersions(workspaceId: string, name: string): Promise<Record<string, string>> {
    const environments = await this.listEnvironments(workspaceId);
    const states = await Promise.all(environments.map((environment) => this.served(workspaceId, environment)));
    const versions: Record<string, string> = {};
    environments.forEach((environment, i) => {
      const version = currentLine(states[i]!.components[name])?.version;
      if (version) versions[environment] = version;
    });
    return versions;
  }

  /** Points an environment at a version that's already published: the same bundle, no rebuild. New messages use its line. */
  async deployVersion(workspaceId: string, name: string, version: string, environment: string): Promise<PublishResult> {
    await this.requireEnvironment(workspaceId, environment);
    const records = await this.log(workspaceId, name);
    if (!records.length) throw new RegistryError(404, `Component "${name}" not found`);
    const record = records.find((r) => r.version === version);
    if (!record) throw new RegistryError(404, `${name}@${version} isn't published`);
    return this.serve(workspaceId, name, environment, record, { created: false, opened: false, warnings: [], moveCurrent: true });
  }

  /**
   * Stops offering a component in an environment: its tool goes away. Its versions stay published, so
   * `publish <name>@<version>` serves one again, and messages already rendered keep loading their line.
   */
  async removeComponent(workspaceId: string, name: string, environment: string): Promise<void> {
    await this.requireEnvironment(workspaceId, environment);
    await this.edit(workspaceId, environment, (state) => {
      const entry = state.components[name];
      if (!entry || entry.current === null) throw new RegistryError(404, `${environment} doesn't serve "${name}"`);
      entry.current = null;
    });
    await this.pointView(workspaceId, environment);
  }

  async listComponents(workspaceId: string): Promise<ComponentSummary[]> {
    const [names, environments] = await Promise.all([this.componentNames(workspaceId), this.listEnvironments(workspaceId)]);
    const [logs, states] = await Promise.all([
      Promise.all(names.map((name) => this.log(workspaceId, name))),
      Promise.all(environments.map((environment) => this.served(workspaceId, environment))),
    ]);
    return names.map((name, i) => {
      const serving: Record<string, string> = {};
      environments.forEach((environment, e) => {
        const version = currentLine(states[e]!.components[name])?.version;
        if (version) serving[environment] = version;
      });
      return {
        name,
        environments: serving,
        versions: logs[i]!.map((r) => r.version).sort((a, b) => compareVersions(b, a)),
      };
    });
  }

  async catalog(workspaceId: string, environment: string): Promise<Catalog> {
    return toCatalog(environment, await this.served(workspaceId, environment));
  }

  /** A bundle by content hash. Looked up within the caller's workspace only: no cross-tenant sharing by hash. */
  async resource(workspaceId: string, hash: string): Promise<UiDocument | undefined> {
    if (!/^[a-f0-9]{16}$/.test(hash)) return undefined;
    return readJson<UiDocument>(this.files, bundleKey(workspaceId, hash));
  }
}
