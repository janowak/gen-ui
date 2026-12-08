import { readFile } from "node:fs/promises";
import { hostBuiltIns, type StaticHosting } from "@app-mcp/runtime/publish";
import { loadBuiltInFiles } from "@app-mcp/runtime/publish/node";
import type { Assets } from "./views.js";

/**
 * Hosts the built-in views from @app-mcp/ui and the `render_view` runtime in `hosting`, and reads the web
 * pages from dist-web/ (both built by `pnpm build`).
 */
export async function loadAssets(hosting: StaticHosting): Promise<Assets> {
  const page = (name: string) => readFile(new URL(`../dist-web/${name}.html`, import.meta.url), "utf8");
  const [builtIns, signIn, cli] = await Promise.all([
    loadBuiltInFiles().then((files) => hostBuiltIns(hosting, files)),
    page("sign-in"),
    page("cli"),
  ]);
  return { builtIns, pages: { "sign-in": signIn, cli } };
}
