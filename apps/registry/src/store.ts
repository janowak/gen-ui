import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  DEFAULT_ENVIRONMENT,
  slugify,
  WorkspaceSlug,
  type Catalog,
  type ComponentManifest,
  type EnvironmentManifest,
  type Theme,
  type Workflow,
} from "@app-mcp/format";
import type { UiDocument, ViewBundle, ViewName } from "@app-mcp/runtime";
import {
  manifestKey,
  PublishError,
  Publisher,
  type ComponentSummary,
  type EnvironmentChange,
  type EnvironmentFile,
  type PublishOptions,
  type PublishResult,
  type RegistryFiles,
  type StaticHosting,
} from "@app-mcp/runtime/publish";
import { statement, type Database, type Statement } from "./db.js";
import type { Quotas } from "./quotas.js";

export type { ComponentSummary, EnvironmentChange, EnvironmentFile, PublishOptions, PublishResult };

/** What a token may do: publish, or everything. Members of a workspace publish; its admins also manage it. */
export type Scope = "publish" | "admin";
export type Role = "member" | "admin";

export interface Membership {
  workspaceId: string;
  userId: string;
  role: Role;
}

export interface TokenSummary {
  id: string;
  name: string;
  scope: Scope;
  environments: string[] | null;
  createdAt: string;
}

export interface WorkspaceInfo {
  id: string;
  name: string;
  /** Short name the CLI and API accept in place of the id. */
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

/** A refused request, with the HTTP status the API answers it with. */
export class RegistryError extends PublishError {}

const now = () => new Date().toISOString();

/** A person's memberships, the active one first: the highest rank, else the one joined last. */
const ACTIVE_FIRST = "m.active_rank DESC, m.created_at DESC";
/** One more than the person's (`user`, a SQL parameter) highest rank: what makes a membership the active one. */
const nextRank = (user: string) => `(SELECT COALESCE(MAX(active_rank), 0) + 1 FROM members WHERE user_id = ${user})`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const newSecret = (scope: Scope) => `gnu_${scope}_${randomBytes(24).toString("base64url")}`;

type EnvironmentRow = { name: string; refresh_url: string | null; last_refresh: string | null };
const ENVIRONMENT_COLUMNS = "name, refresh_url, last_refresh";
const environmentInfo = (row: EnvironmentRow, state: EnvironmentFile, manifestUrl: string): EnvironmentInfo => ({
  name: row.name,
  manifestUrl,
  revision: state.revision,
  refreshUrl: row.refresh_url,
  lastRefresh: row.last_refresh ? (JSON.parse(row.last_refresh) as LastRefresh) : null,
  builtIns: state.builtIns,
});

/** What app-mcp last got back from an environment's refresh URL. */
export interface LastRefresh {
  at: string;
  ok: boolean;
  status?: number;
  error?: string;
}

export interface EnvironmentInfo {
  name: string;
  /** Where @app-mcp/sdk reads what the environment serves. */
  manifestUrl: string;
  /** Bumped by every change to what the environment serves. */
  revision: number;
  /** The company's server endpoint app-mcp calls on each change (@app-mcp/sdk's refresh handler). */
  refreshUrl: string | null;
  lastRefresh: LastRefresh | null;
  /** Whether the environment offers the built-in render_form and render_chart. */
  builtIns: boolean;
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
  private readonly hosting: StaticHosting;
  private readonly views: Record<ViewName, ViewBundle>;
  private readonly viewRuntime?: string;

  /**
   * Accounts and access live in `db`; what's published lives in `files`, and what servers and views
   * load (pointers, manifests) in `hosting`. `views` are the built-in form and chart as hosted
   * (`hostBuiltIns`). Without `quotas` (self-hosted) nothing is capped.
   */
  constructor(
    private readonly db: Database,
    private readonly files: RegistryFiles,
    options: { hosting: StaticHosting; views: Record<ViewName, ViewBundle>; quotas?: Quotas; viewRuntime?: string },
  ) {
    this.quotas = options.quotas;
    this.hosting = options.hosting;
    this.views = options.views;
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

  /** A new workspace with its prod environment. Its caller writes prod's manifest once the rows are in. */
  private async newWorkspace(name: string, slugFrom = name): Promise<{ id: string; statements: Statement[] }> {
    const id = randomUUID();
    const createdAt = now();
    const slug = await this.freeSlug(slugify(slugFrom) || "workspace");
    return {
      id,
      statements: [
        statement("INSERT INTO workspaces (id, name, slug, created_at) VALUES (?, ?, ?, ?)", id, name, slug, createdAt),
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
    await this.publisher(id).createEnvironment(DEFAULT_ENVIRONMENT);
    return id;
  }

  async countWorkspaces(): Promise<number> {
    return Number((await this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM workspaces"))!.n);
  }

  workspace(workspaceId: string): Promise<WorkspaceInfo | undefined> {
    return this.db.get("SELECT id, name, slug FROM workspaces WHERE id = ?", workspaceId);
  }

  async renameWorkspace(workspaceId: string, name: string): Promise<void> {
    await this.db.run("UPDATE workspaces SET name = ? WHERE id = ?", name, workspaceId);
  }

  /** Renames the workspace's short name, which the CLI and API accept in place of its id. */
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

  /** Returns the plaintext token once; only its hash is stored. `environments` limits a publish token. */
  async createToken(workspaceId: string, scope: Scope, name: string, environments?: string[]): Promise<string> {
    for (const environment of environments ?? []) await this.requireEnvironment(workspaceId, environment);
    await this.withinQuota(
      "tokens",
      (max) => `a workspace has at most ${max} tokens. Revoke unused ones first.`,
      "SELECT COUNT(*) AS n FROM tokens WHERE workspace_id = ?",
      workspaceId,
    );
    const token = newSecret(scope);
    await this.db.run(
      "INSERT INTO tokens (id, workspace_id, name, scope, environments, hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      randomUUID(),
      workspaceId,
      name,
      scope,
      environments ? JSON.stringify(environments) : null,
      sha256(token),
      now(),
    );
    return token;
  }

  async listTokens(workspaceId: string): Promise<TokenSummary[]> {
    const rows = await this.db.all<{
      id: string;
      name: string;
      scope: Scope;
      environments: string | null;
      created_at: string;
    }>("SELECT id, name, scope, environments, created_at FROM tokens WHERE workspace_id = ? ORDER BY created_at", workspaceId);
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      scope: r.scope,
      environments: r.environments ? (JSON.parse(r.environments) as string[]) : null,
      createdAt: r.created_at,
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
    await this.publisher(workspaceId).createEnvironment(name);
  }

  async environment(workspaceId: string, name: string): Promise<EnvironmentInfo | undefined> {
    const [row, state] = await Promise.all([
      this.db.get<EnvironmentRow>(`SELECT ${ENVIRONMENT_COLUMNS} FROM environments WHERE workspace_id = ? AND name = ?`, workspaceId, name),
      this.served(workspaceId, name),
    ]);
    return row && environmentInfo(row, state, this.manifestURL(workspaceId, name));
  }

  /** The workspace's environments with their refresh settings, prod first. */
  async listEnvironmentInfo(workspaceId: string): Promise<EnvironmentInfo[]> {
    const rows = await this.db.all<EnvironmentRow>(
      `SELECT ${ENVIRONMENT_COLUMNS} FROM environments WHERE workspace_id = ? ORDER BY name != ?, name`,
      workspaceId,
      DEFAULT_ENVIRONMENT,
    );
    const states = await Promise.all(rows.map((row) => this.served(workspaceId, row.name)));
    return rows.map((row, i) => environmentInfo(row, states[i]!, this.manifestURL(workspaceId, row.name)));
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

  /** Turns the built-in render_form and render_chart on or off in an environment. */
  async setBuiltIns(workspaceId: string, name: string, enabled: boolean): Promise<void> {
    await this.requireEnvironment(workspaceId, name);
    await this.publisher(workspaceId).setBuiltIns(name, enabled);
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
    await this.db.run("DELETE FROM environments WHERE workspace_id = ? AND name = ?", workspaceId, name);
    await this.publisher(workspaceId).deleteEnvironment(name);
  }

  /**
   * Whether the workspace published or saved anything. Every environment has a file from its creation,
   * so an environment counts only once something changed it (its revision moved).
   */
  private async hasFiles(workspaceId: string): Promise<boolean> {
    const keys = await this.files.list(`w/${workspaceId}/`);
    if (keys.some((key) => !key.startsWith(`w/${workspaceId}/environments/`))) return true;
    const states = await Promise.all((await this.listEnvironments(workspaceId)).map((name) => this.served(workspaceId, name)));
    return states.some((state) => state.revision > 0);
  }

  // Members: people who publish to a workspace, signed in with `app-mcp login`

  /**
   * Without a workspace: the person's active one, the one they joined or switched to last, so an accepted
   * invite or a new workspace wins.
   */
  async membership(userId: string, workspaceId?: string): Promise<Membership | undefined> {
    const select = "SELECT m.workspace_id, m.role FROM members m WHERE m.user_id = ?";
    type Row = { workspace_id: string; role: Role };
    const row = workspaceId
      ? await this.db.get<Row>(`${select} AND m.workspace_id = ?`, userId, workspaceId)
      : await this.db.get<Row>(`${select} ORDER BY ${ACTIVE_FIRST} LIMIT 1`, userId);
    return row && { workspaceId: row.workspace_id, userId, role: row.role };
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
    await this.publisher(workspace.id).createEnvironment(DEFAULT_ENVIRONMENT);
    return (await this.membership(user.id, workspace.id))!;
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
    await this.publisher(workspace.id).createEnvironment(DEFAULT_ENVIRONMENT);
    return this.membership(user.id, workspace.id);
  }

  // What an environment serves: the workspace's files, written through @app-mcp/runtime's Publisher.

  /** The publisher of one workspace's files. Environments must exist in the database before it writes to them. */
  publisher(workspaceId: string): Publisher {
    return new Publisher({
      files: this.files,
      hosting: this.hosting,
      workspaceId,
      views: this.views,
      viewRuntime: this.viewRuntime,
      environments: () => this.listEnvironments(workspaceId),
      limits: this.quotas && {
        components: this.quotas.components,
        versionsPerDay: this.quotas.versionsPerDay,
        workflows: this.quotas.workflows,
      },
      onChange: (change) => {
        for (const listener of this.listeners) listener(change);
      },
    });
  }

  /** Everything the environment serves, every line of every component included. Empty until something is saved. */
  served(workspaceId: string, environment: string): Promise<EnvironmentFile> {
    return this.publisher(workspaceId).served(environment);
  }

  /** Where @app-mcp/sdk reads the environment's manifest. */
  manifestURL(workspaceId: string, environment: string): string {
    return this.publisher(workspaceId).manifestURL(environment);
  }

  manifest(workspaceId: string, environment: string): Promise<EnvironmentManifest> {
    return this.publisher(workspaceId).manifest(environment);
  }

  /**
   * Writes the manifest of every environment that has none: environments from before manifests were
   * published get theirs on the next start instead of waiting for a publish. Returns how many it wrote.
   */
  async writeMissingManifests(): Promise<number> {
    const rows = await this.db.all<{ workspace_id: string; name: string }>("SELECT workspace_id, name FROM environments");
    let written = 0;
    for (const { workspace_id: workspaceId, name } of rows) {
      if (await this.hosting.store.get(manifestKey(workspaceId, name))) continue;
      await this.publisher(workspaceId).writeManifest(name);
      written++;
    }
    return written;
  }

  // Workflows: per environment, live in that environment on save.

  listWorkflows(workspaceId: string, environment: string): Promise<Workflow[]> {
    return this.publisher(workspaceId).listWorkflows(environment);
  }

  async getWorkflow(workspaceId: string, environment: string, name: string): Promise<Workflow | undefined> {
    return (await this.listWorkflows(workspaceId, environment)).find((w) => w.name === name);
  }

  /** Creates or replaces a workflow. Returns true when it replaced an existing one. */
  async saveWorkflow(workspaceId: string, environment: string, workflow: Workflow): Promise<boolean> {
    await this.requireEnvironment(workspaceId, environment);
    return this.publisher(workspaceId).saveWorkflow(environment, workflow);
  }

  async deleteWorkflow(workspaceId: string, environment: string, name: string): Promise<void> {
    await this.requireEnvironment(workspaceId, environment);
    await this.publisher(workspaceId).deleteWorkflow(environment, name);
  }

  // Theme and instructions: per environment.

  async getTheme(workspaceId: string, environment: string): Promise<Theme | null> {
    return (await this.served(workspaceId, environment)).theme;
  }

  async setTheme(workspaceId: string, environment: string, theme: Theme | null): Promise<void> {
    await this.requireEnvironment(workspaceId, environment);
    await this.publisher(workspaceId).setTheme(environment, theme);
  }

  async getInstructions(workspaceId: string, environment: string): Promise<string | null> {
    return (await this.served(workspaceId, environment)).instructions;
  }

  /** Replaces the environment's instructions; null or blank clears them. */
  async setInstructions(workspaceId: string, environment: string, instructions: string | null): Promise<void> {
    await this.requireEnvironment(workspaceId, environment);
    await this.publisher(workspaceId).setInstructions(environment, instructions);
  }

  // Components: an append-only log of versions per component; environments point each line at one of them.

  /** Publishes a bundle and points the environment at it. The publisher picks the version (see Publisher.publish). */
  async publish(
    workspaceId: string,
    published: ComponentManifest,
    page: string | undefined,
    environment: string = DEFAULT_ENVIRONMENT,
    options: PublishOptions = {},
  ): Promise<PublishResult> {
    await this.requireEnvironment(workspaceId, environment);
    return this.publisher(workspaceId).publish(published, page, environment, options);
  }

  /** Points an environment at a version that's already published: the same bundle, no rebuild. */
  async deployVersion(workspaceId: string, name: string, version: string, environment: string): Promise<PublishResult> {
    await this.requireEnvironment(workspaceId, environment);
    return this.publisher(workspaceId).deployVersion(name, version, environment);
  }

  /** Stops offering a component in an environment. Its versions stay published. */
  async removeComponent(workspaceId: string, name: string, environment: string): Promise<void> {
    await this.requireEnvironment(workspaceId, environment);
    await this.publisher(workspaceId).removeComponent(name, environment);
  }

  listComponents(workspaceId: string): Promise<ComponentSummary[]> {
    return this.publisher(workspaceId).listComponents();
  }

  catalog(workspaceId: string, environment: string): Promise<Catalog> {
    return this.publisher(workspaceId).catalog(environment);
  }

  /** A bundle by content hash, within the caller's workspace only. */
  resource(workspaceId: string, hash: string): Promise<UiDocument | undefined> {
    return this.publisher(workspaceId).resource(hash);
  }
}
