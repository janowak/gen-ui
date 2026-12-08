import { createHash } from "node:crypto";
import {
  compareVersions,
  componentMetadata,
  isPart,
  isTool,
  MAX_BUNDLE_BYTES,
  MAX_INSTRUCTIONS,
  parseVersion,
  serverInstructions,
  type Catalog,
  type CatalogComponent,
  type ComponentManifest,
  type EnvironmentManifest,
  type Theme,
  type Workflow,
} from "@app-mcp/format";
import { buildManifest } from "../runtime.js";
import { document, viewDocument, type UiBundle, type UiDocument, type ViewBundle, type ViewName } from "../views.js";
import { lineBreaks } from "./compat.js";
import { readJson, update, type RegistryFiles } from "./files.js";
import {
  assetURL,
  externalize,
  loaderShell,
  manifestKey,
  pointerKey,
  putPartFile,
  VIEW_POINTER,
  viewRuntimeKey,
  writePointer,
  type StaticHosting,
} from "./static-assets.js";

/** A refused change, with the HTTP status the registry answers it with. */
export class PublishError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** One published version in a component's log. Records are only ever added. */
interface LogRecord {
  /** `<line>.<revision>` */
  version: string;
  /** Hash of the bundle as it is stored and served. */
  hash: string;
  /** Hash of the bundle as it was built, before its scripts and styles moved out: what a re-publish is compared with. */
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

export const currentLine = (component: ServedComponent | undefined): ServedLine | undefined =>
  component && component.current !== null ? component.lines[component.current] : undefined;

/** The parts an environment's `render_view` page loads: the current line of every component that is one. */
export function servedParts(state: EnvironmentFile): Record<string, PartKeys> {
  const parts: Record<string, PartKeys> = {};
  for (const [name, component] of Object.entries(state.components).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const line = currentLine(component);
    if (line?.part && isPart(line.manifest)) parts[name] = line.part;
  }
  return parts;
}

/** The catalog an environment serves: the line of each component new messages get. */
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

export interface ComponentSummary {
  name: string;
  /** The version each environment gives new messages. */
  environments: Record<string, string>;
  /** Every published version, newest first. */
  versions: string[];
}

export interface EnvironmentChange {
  workspaceId: string;
  environment: string;
  revision: number;
}

/** Caps on what a workspace can make. None by default. */
export interface PublishLimits {
  /** Component names; each keeps all its versions. */
  components?: number;
  /** New component versions a workspace may publish in 24 hours. */
  versionsPerDay?: number;
  /** Workflows in one environment. */
  workflows?: number;
}

export interface PublisherOptions {
  /** Where bundles, component logs and environment catalogs are kept. */
  files: RegistryFiles;
  /** The public files views load, and each environment's manifest. */
  hosting: StaticHosting;
  workspaceId: string;
  /** The built-in form and chart views as hosted (`hostBuiltIns`), for the manifests. */
  views: Record<ViewName, ViewBundle>;
  /** Hash of the hosted `render_view` runtime (`hostBuiltIns`). Without it, no parts. */
  viewRuntime?: string;
  /** Every environment of the workspace, prod first. */
  environments(): Promise<string[]>;
  limits?: PublishLimits;
  /** Called after every change to what an environment serves, once its manifest is written. */
  onChange?(change: EnvironmentChange): void;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const now = () => new Date().toISOString();
const logKey = (workspaceId: string, name: string) => `w/${workspaceId}/components/${name}.json`;
const bundleKey = (workspaceId: string, hash: string) => `w/${workspaceId}/bundles/${hash}.json`;
const environmentKey = (workspaceId: string, environment: string) => `w/${workspaceId}/environments/${environment}.json`;
const bundleHash = (html: string, resourceMeta?: Record<string, unknown>) =>
  sha256(resourceMeta ? JSON.stringify({ html, _meta: resourceMeta }) : html).slice(0, 16);

/**
 * Hosts send the server instructions on every turn: the environment's instructions plus the workflows
 * without params must fit. Commands don't count; their steps go out only when someone runs them.
 */
export function checkInstructions(instructions: string | null, workflows: Workflow[]): void {
  const length = serverInstructions(instructions, workflows)?.length ?? 0;
  if (length <= MAX_INSTRUCTIONS) return;
  const biggest = workflows
    .filter((w) => !w.params.length)
    .sort((a, b) => b.instructions.length - a.instructions.length)
    .slice(0, 3)
    .map((w) => `${w.name} (${w.instructions.length})`);
  throw new PublishError(
    400,
    `The server instructions would be ${length} characters; hosts get at most ${MAX_INSTRUCTIONS}. Shorten the instructions or these workflows, or give them params so they become commands: ${biggest.join(", ") || "none"}`,
  );
}

/**
 * Publishing into one workspace's files: the append-only log of each component's versions, each
 * environment's catalog, the public pointers views load and the manifest @app-mcp/sdk serves. The
 * registry runs it behind its API; `app-mcp publish --out` runs it on a directory you host.
 */
export class Publisher {
  constructor(private readonly options: PublisherOptions) {}

  private get files() {
    return this.options.files;
  }
  private get hosting() {
    return this.options.hosting;
  }
  private get workspaceId() {
    return this.options.workspaceId;
  }

  /** Everything the environment serves, every line of every component included. Empty until something is saved. */
  async served(environment: string): Promise<EnvironmentFile> {
    return (await readJson<EnvironmentFile>(this.files, environmentKey(this.workspaceId, environment))) ?? emptyEnvironment();
  }

  /** The public URL of an environment's manifest, for @app-mcp/sdk. */
  manifestURL(environment: string): string {
    return assetURL(this.hosting, manifestKey(this.workspaceId, environment));
  }

  /**
   * Changes what an environment serves and bumps its revision in the same write. `mutate` edits the
   * state in place; when it changes nothing, nothing is written. Returns the new revision, if any.
   */
  private async edit<R>(
    environment: string,
    mutate: (state: EnvironmentFile) => R | Promise<R>,
  ): Promise<{ result: R; revision?: number }> {
    let revision: number | undefined;
    const result = await update<EnvironmentFile, R>(this.files, environmentKey(this.workspaceId, environment), async (current) => {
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
    return { result, revision };
  }

  /** Writes the manifest for what the environment serves now, then tells the listener about a new revision. */
  private async settle(environment: string, revision: number | undefined): Promise<void> {
    await this.writeManifest(environment);
    if (revision !== undefined) this.options.onChange?.({ workspaceId: this.workspaceId, environment, revision });
  }

  /** An edit that is done once its manifest is written. */
  private async change<R>(environment: string, mutate: (state: EnvironmentFile) => R | Promise<R>): Promise<R> {
    const { result, revision } = await this.edit(environment, mutate);
    await this.settle(environment, revision);
    return result;
  }

  // Workflows, theme, instructions and the built-ins: per environment, live on save.

  async listWorkflows(environment: string): Promise<Workflow[]> {
    return (await this.served(environment)).workflows;
  }

  /** Creates or replaces a workflow. Returns true when it replaced an existing one. */
  async saveWorkflow(environment: string, workflow: Workflow): Promise<boolean> {
    const max = this.options.limits?.workflows;
    return this.change(environment, (state) => {
      const others = state.workflows.filter((w) => w.name !== workflow.name);
      const existed = others.length !== state.workflows.length;
      if (!existed && max !== undefined && others.length >= max)
        throw new PublishError(403, `Quota reached: an environment has at most ${max} workflows. Delete some first.`);
      checkInstructions(state.instructions, [...others, workflow]);
      state.workflows = [...others, workflow].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return existed;
    });
  }

  async deleteWorkflow(environment: string, name: string): Promise<void> {
    await this.change(environment, (state) => {
      if (!state.workflows.some((w) => w.name === name)) throw new PublishError(404, `Workflow "${name}" not found in ${environment}`);
      state.workflows = state.workflows.filter((w) => w.name !== name);
    });
  }

  async setTheme(environment: string, theme: Theme | null): Promise<void> {
    await this.change(environment, (state) => {
      state.theme = theme;
    });
  }

  /** Replaces the environment's instructions; null or blank clears them. */
  async setInstructions(environment: string, instructions: string | null): Promise<void> {
    const text = instructions?.trim() || null;
    await this.change(environment, (state) => {
      checkInstructions(text, state.workflows);
      state.instructions = text;
    });
  }

  async setBuiltIns(environment: string, enabled: boolean): Promise<void> {
    await this.change(environment, (state) => {
      state.builtIns = enabled;
    });
  }

  // Components: an append-only log of versions per component; environments point each line at one of them.

  private async log(name: string): Promise<LogRecord[]> {
    return (await readJson<ComponentLog>(this.files, logKey(this.workspaceId, name)))?.records ?? [];
  }

  async componentNames(): Promise<string[]> {
    const prefix = `w/${this.workspaceId}/components/`;
    return (await this.files.list(prefix)).map((key) => key.slice(prefix.length, -".json".length));
  }

  /** Refuses a new version once the workspace is at its caps. */
  private async publishLimits(isNew: boolean): Promise<void> {
    const limits = this.options.limits;
    if (!limits) return;
    const names = await this.componentNames();
    if (isNew && limits.components !== undefined && names.length >= limits.components)
      throw new PublishError(403, `Quota reached: a workspace has at most ${limits.components} components.`);
    if (limits.versionsPerDay === undefined) return;
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const logs = await Promise.all(names.map((other) => this.log(other)));
    if (logs.flat().filter((record) => record.at > since).length >= limits.versionsPerDay)
      throw new PublishError(
        403,
        `Quota reached: a workspace publishes at most ${limits.versionsPerDay} new versions in 24 hours. Try again later.`,
      );
  }

  /**
   * Publishes a bundle and points the environment at it. The version is picked here:
   * - the same bundle and manifest as a published version: that version again, so CI jobs can be re-run;
   * - compatible with the line the environment serves (else with the newest line): that line's next revision,
   *   which every message rendered on the line then shows;
   * - breaking (`lineBreaks`): revision 1 of a new line. Messages rendered on older lines stay on them.
   *
   * `line` publishes to that line whatever the change (a fix for an older line) and leaves the line new
   * messages use alone; `newLine` opens a line whatever the change.
   */
  async publish(
    published: ComponentManifest,
    page: string | undefined,
    environment: string,
    options: PublishOptions = {},
  ): Promise<PublishResult> {
    // `part` names files next to the manifest on the publisher's disk: here they are asset keys, kept on the record.
    const { part: _files, ...manifest } = published;
    const { name } = manifest;
    const files = options.part;
    if (isTool(manifest) && page === undefined) throw new PublishError(400, `${name} has its own tool, so it needs its HTML page`);
    if (isPart(manifest) && !files) throw new PublishError(400, `${name} is a part, so it needs its part module`);
    if (isPart(manifest) && !this.options.viewRuntime)
      throw new PublishError(400, "Parts need the render_view runtime from @app-mcp/kit, which isn't hosted here");
    // What a re-publish is compared with: what was built, before scripts and styles move out.
    const built = isPart(manifest) ? [page ?? "", files!.js, files!.css ?? ""].join("\0") : page!;
    const sourceHash = sha256(built).slice(0, 16);

    let html: string | undefined;
    let resourceMeta: Record<string, unknown> | undefined;
    if (isTool(manifest)) {
      const resource = await externalize(page!, this.hosting);
      if (new TextEncoder().encode(resource.html).byteLength > MAX_BUNDLE_BYTES)
        throw new PublishError(413, `HTML shell exceeds ${MAX_BUNDLE_BYTES} bytes; move large inline markup into scripts or styles`);
      html = resource.html;
      resourceMeta = componentMetadata(manifest.csp, resource._meta);
    }
    let part: PartKeys | undefined;
    if (isPart(manifest)) {
      const css = files!.css === undefined ? undefined : await putPartFile(this.hosting, files!.css, "css");
      part = { js: await putPartFile(this.hosting, files!.js, "js"), ...(css ? { css } : {}) };
    }
    // A component that is only a part has no page: its hash is of its files.
    const hash = html === undefined ? sha256(JSON.stringify(part)).slice(0, 16) : bundleHash(html, resourceMeta);
    const json = JSON.stringify(manifest);
    const serving = (await this.served(environment)).components[name]?.current ?? undefined;

    let created = false;
    let opened = false;
    let warnings: string[] = [];
    const record = await update<ComponentLog, LogRecord>(this.files, logKey(this.workspaceId, name), async (log) => {
      const records = log?.records ?? [];
      const lineOf = (r: LogRecord) => parseVersion(r.version).line;
      const newestOf = (line: number) => records.filter((r) => lineOf(r) === line).at(-1);
      const newestLine = Math.max(0, ...records.map(lineOf));
      created = opened = false;
      warnings = [];
      if (options.line !== undefined && !newestOf(options.line))
        throw new PublishError(404, `${name} has no line ${options.line}. Its newest line is ${newestLine || "not published yet"}.`);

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
      await this.publishLimits(records.length === 0);

      const revision = (newestOf(line) ? parseVersion(newestOf(line)!.version).revision : 0) + 1;
      const next: LogRecord = { version: `${line}.${revision}`, hash, sourceHash, manifest, ...(part ? { part } : {}), at: now() };
      // The bundle is in place before the log names it, and the log before any environment points at it.
      if (html !== undefined)
        await this.files.put(bundleKey(this.workspaceId, hash), JSON.stringify({ html, ...(resourceMeta ? { _meta: resourceMeta } : {}) }));
      return { next: { records: [...records, next] }, result: next };
    });
    return this.serve(name, environment, record, { created, opened, warnings, moveCurrent: options.line === undefined });
  }

  /**
   * Points a line of the environment at a version, then its public pointer, then the manifest. Publishing
   * what the environment already serves changes nothing but still rewrites the pointer and the manifest,
   * so a publish whose last step failed is finished by running it again.
   */
  private async serve(
    name: string,
    environment: string,
    record: LogRecord,
    result: { created: boolean; opened: boolean; warnings: string[]; moveCurrent: boolean },
  ): Promise<PublishResult> {
    const { line } = parseVersion(record.version);
    const { revision } = await this.edit(environment, (state) => {
      const entry = (state.components[name] ??= { current: null, lines: {} });
      entry.lines[line] = {
        version: record.version,
        hash: record.hash,
        manifest: record.manifest,
        ...(record.part ? { part: record.part } : {}),
      };
      if (result.moveCurrent || entry.current === null) entry.current = line;
    });
    if (isTool(record.manifest)) {
      const bundle = await this.resource(record.hash);
      if (!bundle) throw new PublishError(500, `The bundle of ${name}@${record.version} is missing`);
      await writePointer(this.hosting, pointerKey(this.workspaceId, environment, name, line), bundle.html);
    }
    await this.pointView(environment);
    await this.settle(environment, revision);
    return {
      version: record.version,
      line,
      hash: record.hash,
      created: result.created,
      opened: result.opened,
      environment,
      environments: await this.servedVersions(name),
      warnings: result.warnings,
    };
  }

  /**
   * Points the environment's `render_view` page at the parts it serves now. The page is one pointer, so
   * every view, in new messages and old ones, loads the current parts within the pointer's max age.
   */
  private async pointView(environment: string): Promise<void> {
    const runtime = this.options.viewRuntime;
    if (!runtime) return;
    const parts = servedParts(await this.served(environment));
    const key = pointerKey(this.workspaceId, environment, VIEW_POINTER.name, VIEW_POINTER.line);
    if (!Object.keys(parts).length) return this.hosting.store.delete(key);
    const { html } = viewDocument({
      shared: assetURL(this.hosting, viewRuntimeKey(runtime, "")),
      parts: Object.fromEntries(
        Object.entries(parts).map(([name, part]) => [
          name,
          { js: assetURL(this.hosting, part.js), ...(part.css ? { css: assetURL(this.hosting, part.css) } : {}) },
        ]),
      ),
    });
    await writePointer(this.hosting, key, html);
  }

  /** The version of the component each environment gives new messages, prod first. */
  private async servedVersions(name: string): Promise<Record<string, string>> {
    const environments = await this.options.environments();
    const states = await Promise.all(environments.map((environment) => this.served(environment)));
    const versions: Record<string, string> = {};
    environments.forEach((environment, i) => {
      const version = currentLine(states[i]!.components[name])?.version;
      if (version) versions[environment] = version;
    });
    return versions;
  }

  /** Points an environment at a version that's already published: the same bundle, no rebuild. New messages use its line. */
  async deployVersion(name: string, version: string, environment: string): Promise<PublishResult> {
    const records = await this.log(name);
    if (!records.length) throw new PublishError(404, `Component "${name}" not found`);
    const record = records.find((r) => r.version === version);
    if (!record) throw new PublishError(404, `${name}@${version} isn't published`);
    return this.serve(name, environment, record, { created: false, opened: false, warnings: [], moveCurrent: true });
  }

  /**
   * Stops offering a component in an environment: its tool goes away. Its versions stay published, so
   * `publish <name>@<version>` serves one again, and messages already rendered keep loading their line.
   */
  async removeComponent(name: string, environment: string): Promise<void> {
    const { revision } = await this.edit(environment, (state) => {
      const entry = state.components[name];
      if (!entry || entry.current === null) throw new PublishError(404, `${environment} doesn't serve "${name}"`);
      entry.current = null;
    });
    await this.pointView(environment);
    await this.settle(environment, revision);
  }

  async listComponents(): Promise<ComponentSummary[]> {
    const [names, environments] = await Promise.all([this.componentNames(), this.options.environments()]);
    const [logs, states] = await Promise.all([
      Promise.all(names.map((name) => this.log(name))),
      Promise.all(environments.map((environment) => this.served(environment))),
    ]);
    return names.map((name, i) => {
      const serving: Record<string, string> = {};
      environments.forEach((environment, e) => {
        const version = currentLine(states[e]!.components[name])?.version;
        if (version) serving[environment] = version;
      });
      return { name, environments: serving, versions: logs[i]!.map((r) => r.version).sort((a, b) => compareVersions(b, a)) };
    });
  }

  async catalog(environment: string): Promise<Catalog> {
    return toCatalog(environment, await this.served(environment));
  }

  /** A bundle by content hash, within this workspace only: no sharing across workspaces by hash. */
  async resource(hash: string): Promise<UiDocument | undefined> {
    if (!/^[a-f0-9]{16}$/.test(hash)) return undefined;
    return readJson<UiDocument>(this.files, bundleKey(this.workspaceId, hash));
  }

  /**
   * The manifest of what the environment serves: every line's document is its loader, the same for
   * every revision of the line, and `render_view`'s page loads the environment's view pointer.
   */
  async manifest(environment: string): Promise<EnvironmentManifest> {
    const state = await this.served(environment);
    const origin = new URL(assetURL(this.hosting, "")).origin;
    const loader = async (name: string, line: string): Promise<UiBundle | undefined> => {
      const served = state.components[name]?.lines[line];
      if (!served || !isTool(served.manifest)) return undefined;
      const bundle = await this.resource(served.hash);
      if (!bundle) return undefined;
      const meta = document(bundle)._meta;
      return {
        html: loaderShell(this.hosting, pointerKey(this.workspaceId, environment, name, Number(line))),
        ...(meta ? { _meta: meta } : {}),
      };
    };
    const catalog = toCatalog(environment, state);
    const bundles: Record<string, UiBundle> = {};
    const lines: Record<string, UiBundle> = {};
    await Promise.all(
      Object.entries(state.components).flatMap(([name, component]) =>
        Object.keys(component.lines).map(async (line) => {
          const value = await loader(name, line);
          if (value === undefined) return;
          lines[`${name}/${line}`] = value;
          if (String(component.current) === line) bundles[name] = value;
        }),
      ),
    );
    const view =
      this.options.viewRuntime && Object.keys(servedParts(state)).length
        ? {
            html: loaderShell(this.hosting, pointerKey(this.workspaceId, environment, VIEW_POINTER.name, VIEW_POINTER.line)),
            // Part styles are fetched by the page, hence connectDomains.
            _meta: { ui: { csp: { resourceDomains: [origin], connectDomains: [origin] } } },
          }
        : undefined;
    return buildManifest(
      { catalog, bundles, lines, revision: state.revision, ...(view ? { view } : {}) },
      { views: this.options.views, environment },
    );
  }

  /** Starts an environment that serves nothing yet but the built-ins, with its manifest. */
  async createEnvironment(environment: string): Promise<void> {
    await update<EnvironmentFile, void>(this.files, environmentKey(this.workspaceId, environment), async (current) =>
      current ? { result: undefined } : { next: emptyEnvironment(), result: undefined },
    );
    await this.writeManifest(environment);
  }

  /** Deletes what an environment serves: its catalog, manifest and the pointers of its lines. Published versions stay. */
  async deleteEnvironment(environment: string): Promise<void> {
    const state = await this.served(environment);
    await this.files.delete(environmentKey(this.workspaceId, environment));
    for (const [component, { lines }] of Object.entries(state.components))
      for (const line of Object.keys(lines))
        await this.hosting.store.delete(pointerKey(this.workspaceId, environment, component, Number(line)));
    await this.hosting.store.delete(pointerKey(this.workspaceId, environment, VIEW_POINTER.name, VIEW_POINTER.line));
    await this.hosting.store.delete(manifestKey(this.workspaceId, environment));
  }

  /** Writes the environment's manifest where @app-mcp/sdk reads it. */
  async writeManifest(environment: string): Promise<void> {
    const manifest = await this.manifest(environment);
    await this.hosting.store.put(
      manifestKey(this.workspaceId, environment),
      new TextEncoder().encode(JSON.stringify(manifest)),
      "application/json; charset=utf-8",
    );
  }
}
