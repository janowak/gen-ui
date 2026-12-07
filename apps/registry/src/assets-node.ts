import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { loadViewAssets } from "@app-mcp/runtime/serve";
import { MANAGEMENT_VIEWS, type Assets } from "./views.js";

const require = createRequire(import.meta.url);

let loaded: Promise<Assets> | undefined;

/** Reads the views from @app-mcp/ui and the web pages from dist-web/ (both built by `pnpm build`), once per process. */
export function loadAssets(): Promise<Assets> {
  loaded ??= (async () => {
    const view = (name: string) => readFile(require.resolve(`@app-mcp/ui/views/${name}.html`), "utf8");
    const page = (name: string) => readFile(new URL(`../dist-web/${name}.html`, import.meta.url), "utf8");
    const names = ["form", "chart", ...MANAGEMENT_VIEWS] as const;
    const runtime = await loadViewAssets();
    const [views, signIn, consent, manage, cli] = await Promise.all([
      Promise.all(names.map(view)),
      page("sign-in"),
      page("consent"),
      page("manage"),
      page("cli"),
    ]);
    return {
      views: Object.fromEntries(names.map((name, i) => [name, views[i]!])) as Assets["views"],
      ...(runtime ? { viewRuntimeFiles: { hash: runtime.hash, files: Object.fromEntries(runtime.files) } } : {}),
      pages: { "sign-in": signIn, consent, manage, cli },
    };
  })();
  return loaded;
}
