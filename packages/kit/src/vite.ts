import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import { isPart, isTool, MAX_PUBLISH_BYTES, VIEW_SHARED_MODULES } from "@app-mcp/format";
import { build, type Logger, type Plugin, type PluginOption, type ResolvedConfig, type UserConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import { devPlugin } from "./dev/plugin.js";
import { DEFAULT_COMPONENT, loadManifest } from "./load.js";

export interface AppMcpPluginOptions {
  /** Module whose default export is `defineComponent(...)`. Default `src/component.ts`. Must not touch the DOM. */
  component?: string;
  /** Module whose default export is `definePart(...)`. Default `src/part.ts` or `src/part.tsx`. */
  part?: string;
  /** Warn above this bundle size, in KB. Default 500. The registry rejects bundles above 25 MB. */
  budgetKb?: number;
}

const PART_JS = "part.js";
const PART_CSS = "part.css";
const MANIFEST = "app-mcp.component.json";

/** Set while a page build runs the part build of the same component, with the same vite.config. */
const NESTED = Symbol.for("app-mcp.part-build");
const nested = () => (globalThis as Record<symbol, unknown>)[NESTED] === true;

const rootOf = (config: { root?: string }) => (config.root ? resolve(config.root) : process.cwd());
/** A component with an index.html builds a page (its own tool). Without one it is only a part. */
const hasPage = (root: string) => existsSync(resolve(root, "index.html"));
const buildsPart = (root: string) => nested() || !hasPage(root);

function partEntry(root: string, option?: string): string | undefined {
  return (option ? [option] : ["src/part.ts", "src/part.tsx"]).map((file) => resolve(root, file)).find((file) => existsSync(file));
}

const kb = (bytes: number) => `${Math.round(bytes / 1024)} KB`;

/**
 * Builds a portable single-file HTML component plus `app-mcp.component.json`, both in
 * the output directory, ready for `app-mcp publish`. The registry extracts JS/CSS into
 * immutable static assets; local MCPs continue to serve the portable HTML.
 *
 * In dev (`vite` or `app-mcp dev`), serves a local MCP Apps host at `/` that renders the component
 * with a props form, theme controls and mock tools, and reloads it when files change.
 */
export function appMcp(options: AppMcpPluginOptions = {}): PluginOption[] {
  const budget = (options.budgetKb ?? 500) * 1024;
  let root = process.cwd();
  let outDir = "dist";
  let logger: Logger | undefined;
  let summary: string | undefined;

  let resolved: ResolvedConfig | undefined;
  let withPart = false;

  const plugin: Plugin = {
    name: "app-mcp",
    apply: (config, env) => env.command === "build" && !buildsPart(rootOf(config)),
    enforce: "post",
    configResolved(config) {
      resolved = config;
      root = config.root;
      outDir = relative(root, resolve(root, config.build.outDir)) || ".";
      logger = config.logger;
    },
    generateBundle: {
      // After vite-plugin-singlefile's generateBundle (also order "post", listed first) has inlined everything.
      order: "post",
      async handler(_, bundle) {
        const pages = Object.values(bundle).filter((file) => file.fileName.endsWith(".html"));
        const page = pages[0];
        if (pages.length !== 1 || !page || page.type !== "asset") {
          this.error(`app-mcp: a component builds to exactly one HTML page, found ${pages.length}. Use a single index.html entry.`);
        }
        const leftovers = Object.keys(bundle).filter((name) => name !== page.fileName);
        if (leftovers.length) {
          this.error(
            `app-mcp: not inlined into ${page.fileName}: ${leftovers.join(", ")}. Portable builds need one HTML file; import assets from code so Vite can inline them.`,
          );
        }

        const bytes = Buffer.byteLength(page.source);
        if (bytes > MAX_PUBLISH_BYTES)
          this.error(`app-mcp: ${page.fileName} is ${kb(bytes)}; the build budget is ${kb(MAX_PUBLISH_BYTES)}.`);
        if (bytes > budget)
          this.warn(`${page.fileName} is ${kb(bytes)}, over the ${kb(budget)} budget. Large bundles render slowly in chat.`);

        let manifest: Awaited<ReturnType<typeof loadManifest>>;
        try {
          manifest = await loadManifest(root, options.component);
        } catch (cause) {
          this.error(`app-mcp: ${cause instanceof Error ? cause.message : String(cause)}`);
        }

        if (!isTool(manifest)) {
          this.error(
            `app-mcp: ${manifest.name} is only a part (surfaces: ["part"]), so it needs no index.html. Remove it, or add "tool" to surfaces.`,
          );
        }
        withPart = isPart(manifest);

        this.emitFile({
          type: "asset",
          fileName: MANIFEST,
          source: `${JSON.stringify({ ...manifest, bundle: page.fileName }, null, 2)}\n`,
        });
        summary = `app-mcp: ${manifest.name} → ${outDir}/${page.fileName} (${kb(bytes)}) + ${outDir}/${MANIFEST}`;
      },
    },
    async closeBundle() {
      if (summary) logger?.info(summary);
      summary = undefined;
      if (!withPart || !resolved) return;
      // The same component again as a part module, next to the page: same vite.config, so the same plugins.
      const globals = globalThis as Record<symbol, unknown>;
      globals[NESTED] = true;
      try {
        await build({
          root,
          mode: resolved.mode,
          logLevel: resolved.logLevel,
          configFile: resolved.configFile ?? false,
          ...(resolved.configFile ? {} : { plugins: [appMcp(options)] }),
          build: { outDir: resolved.build.outDir, emptyOutDir: false, watch: null },
        });
      } finally {
        globals[NESTED] = false;
      }
    },
  };

  /**
   * The component as a part: one ES module that default-exports `definePart(...)` and one stylesheet.
   * What every part shares (`VIEW_SHARED_MODULES`: the kit, zod, React) stays an import, which the
   * view's import map resolves, so a page with ten React parts loads React once.
   */
  const part: Plugin = {
    name: "app-mcp:part",
    apply: (config, env) => env.command === "build" && buildsPart(rootOf(config)),
    enforce: "post",
    config(config): UserConfig {
      const entry = partEntry(rootOf(config), options.part);
      if (!entry) {
        throw new Error(
          `app-mcp: no ${options.part ?? "src/part.ts"} in ${rootOf(config)}. A part default-exports definePart(component, render) from it; a component with its own tool also needs an index.html.`,
        );
      }
      return {
        define: { "process.env.NODE_ENV": JSON.stringify("production") },
        build: {
          copyPublicDir: false,
          target: "es2022",
          // Left as written: older targets rewrite light-dark() into variables that need a color-scheme rule in the same sheet.
          cssTarget: ["chrome125", "firefox128", "safari17.5"],
          cssCodeSplit: false,
          lib: { entry, formats: ["es"], fileName: () => PART_JS, cssFileName: PART_CSS.replace(/\.css$/, "") },
          rollupOptions: { external: Object.keys(VIEW_SHARED_MODULES) },
        },
      };
    },
    configResolved(config) {
      root = config.root;
      outDir = relative(root, resolve(root, config.build.outDir)) || ".";
      logger = config.logger;
    },
    generateBundle: {
      order: "post",
      async handler(_, bundle) {
        const extra = Object.keys(bundle).filter((name) => name !== PART_JS && name !== PART_CSS);
        if (!bundle[PART_JS] || extra.length) {
          this.error(
            `app-mcp: a part builds to ${PART_JS} and ${PART_CSS}, found ${Object.keys(bundle).join(", ")}. Import assets from code so Vite inlines them, and avoid dynamic imports.`,
          );
        }
        let manifest: Awaited<ReturnType<typeof loadManifest>>;
        try {
          manifest = await loadManifest(root, options.component);
        } catch (cause) {
          this.error(`app-mcp: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
        if (!isPart(manifest)) this.error(`app-mcp: ${manifest.name} has no index.html, so it must be a part: set surfaces: ["part"].`);
        if (isTool(manifest) && !nested()) {
          this.error(
            `app-mcp: ${manifest.name} has its own tool (surfaces includes "tool"), so it needs an index.html that calls mountPart.`,
          );
        }
        const files = { js: PART_JS, ...(bundle[PART_CSS] ? { css: PART_CSS } : {}) };
        this.emitFile({
          type: "asset",
          fileName: MANIFEST,
          source: `${JSON.stringify({ ...manifest, ...(nested() ? { bundle: "index.html" } : {}), part: files }, null, 2)}\n`,
        });
        const size = (name: string) => {
          const file = bundle[name];
          return file ? kb(Buffer.byteLength(file.type === "chunk" ? file.code : file.source)) : "";
        };
        summary = `app-mcp: ${manifest.name} part → ${outDir}/${PART_JS} (${size(PART_JS)})${files.css ? ` + ${outDir}/${PART_CSS} (${size(PART_CSS)})` : ""}`;
      },
    },
    closeBundle() {
      if (summary) logger?.info(summary);
      summary = undefined;
    },
  };

  const page = (plugin: Plugin): Plugin => ({ ...plugin, apply: (config, env) => env.command === "build" && !buildsPart(rootOf(config)) });
  return [page(viteSingleFile() as Plugin), plugin, part, devPlugin({ component: options.component ?? DEFAULT_COMPONENT })];
}
