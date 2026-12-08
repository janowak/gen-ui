// Node pieces for publishing: registry files and static assets in directories, and the built-ins read from
// the installed @app-mcp/ui and @app-mcp/kit.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DEFAULT_ENVIRONMENT, EnvironmentName } from "@app-mcp/format";
import { loadViewAssets } from "../serve.js";
import { createRequire } from "node:module";
import { directoryFiles } from "./files-node.js";
import { hostBuiltIns, type BuiltInFiles } from "./hosting.js";
import { Publisher, type EnvironmentChange } from "./publisher.js";
import { fileAssetStore } from "./static-assets-node.js";

export { directoryFiles } from "./files-node.js";
export { fileAssetStore } from "./static-assets-node.js";

const require = createRequire(import.meta.url);

/** The built-in views from @app-mcp/ui and the `render_view` runtime from @app-mcp/kit, as installed. */
export async function loadBuiltInFiles(): Promise<BuiltInFiles> {
  const view = (name: string) => readFile(require.resolve(`@app-mcp/ui/views/${name}.html`), "utf8");
  const [form, chart, runtime] = await Promise.all([view("form"), view("chart"), loadViewAssets()]);
  return {
    views: { form, chart },
    ...(runtime ? { viewRuntime: { hash: runtime.hash, files: Object.fromEntries(runtime.files) } } : {}),
  };
}

/** `app-mcp.json` at the top of a static registry: which id its files use and where `public/` is hosted. */
export interface StaticRegistryConfig {
  workspaceId: string;
  /** Where `public/` is served, ending in `/`. */
  baseURL: string;
}

export const STATIC_CONFIG = "app-mcp.json";

export interface StaticRegistry {
  config: StaticRegistryConfig;
  /** Upload this directory to `config.baseURL`. */
  publicDir: string;
  publisher: Publisher;
  environments(): Promise<string[]>;
}

/**
 * A registry kept in a directory, with no server: `files/` holds the component logs and environment
 * catalogs (keep it between publishes, e.g. in git or synced back), and `public/` the files views load
 * and each environment's manifest, to upload to any static host at `baseURL`. One writer at a time.
 *
 * The first use needs `baseURL`; it is kept in `app-mcp.json` with a workspace id, and a different one
 * later is refused, since published documents already name the old address.
 */
export async function openStaticRegistry(
  directory: string,
  options: { baseURL?: string; onChange?: (change: EnvironmentChange) => void } = {},
): Promise<StaticRegistry> {
  const root = resolve(directory);
  const configPath = join(root, STATIC_CONFIG);
  const existing = await readFile(configPath, "utf8")
    .then((text) => JSON.parse(text) as StaticRegistryConfig)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw new Error(`${configPath}: ${error.message}`);
    });
  const given = options.baseURL && (options.baseURL.endsWith("/") ? options.baseURL : `${options.baseURL}/`);
  if (given) {
    const url = new URL(given);
    if (!["https:", "http:"].includes(url.protocol) || url.search || url.hash)
      throw new Error("--base-url must be an http(s) directory URL");
  }
  if (existing && given && existing.baseURL !== given)
    throw new Error(
      `${directory} is published for ${existing.baseURL}. Published views name that address, so publish to a new directory for ${given}.`,
    );
  const config = existing ?? (given ? { workspaceId: randomUUID(), baseURL: given } : undefined);
  if (!config) throw new Error(`${directory} isn't a static app-mcp registry yet: pass --base-url, where its public/ will be served`);
  if (!existing) {
    await mkdir(root, { recursive: true });
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  }

  const files = directoryFiles(join(root, "files"));
  const publicDir = join(root, "public");
  const hosting = { baseURL: config.baseURL, store: fileAssetStore(publicDir) };
  const builtIns = await hostBuiltIns(hosting, await loadBuiltInFiles());
  const environments = async () => {
    const prefix = `w/${config.workspaceId}/environments/`;
    const names = (await files.list(prefix)).map((key) => key.slice(prefix.length, -".json".length));
    return [DEFAULT_ENVIRONMENT, ...names.filter((name) => name !== DEFAULT_ENVIRONMENT && EnvironmentName.safeParse(name).success).sort()];
  };
  const publisher = new Publisher({
    files,
    hosting,
    workspaceId: config.workspaceId,
    views: builtIns.views,
    ...(builtIns.viewRuntime ? { viewRuntime: builtIns.viewRuntime } : {}),
    environments,
    ...(options.onChange ? { onChange: options.onChange } : {}),
  });
  return { config, publicDir, publisher, environments };
}
