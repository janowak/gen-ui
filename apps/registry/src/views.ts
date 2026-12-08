import { viewBundles, type ViewName } from "@app-mcp/runtime";
import type { HostedBuiltIns } from "@app-mcp/runtime/publish";

export type { ViewName };

/**
 * What the registry serves besides published files. Each runtime loads it its own way: Node hosts the
 * built-ins at start (assets-node.ts), the Worker ships them prebuilt (scripts/build-static.ts).
 */
export interface Assets {
  /** The built-in form and chart views and the `render_view` runtime, already in static hosting. */
  builtIns: HostedBuiltIns;
  /** Sign-in and the CLI's sign-in page, built from web/ into dist-web/. */
  pages: Record<"sign-in" | "cli", string>;
}

/** The built-ins from their JSON (scripts/build-static.ts), with the placeholder address made the real one. */
export function builtInsFromJSON(json: string, baseURL: string): HostedBuiltIns {
  const base = new URL(baseURL.endsWith("/") ? baseURL : `${baseURL}/`);
  const parsed = JSON.parse(
    json.replaceAll(PLACEHOLDER_ASSET_URL, base.href).replaceAll(new URL(PLACEHOLDER_ASSET_URL).origin, base.origin),
  ) as HostedBuiltIns;
  // A view's URI is its content's hash: the real address changes the content.
  return { ...parsed, views: viewBundles({ form: parsed.views.form, chart: parsed.views.chart }) };
}

/** Where scripts/build-static.ts puts the built-ins; the Worker swaps in its asset URL. */
export const PLACEHOLDER_ASSET_URL = "https://app-mcp-assets.invalid/assets/";
