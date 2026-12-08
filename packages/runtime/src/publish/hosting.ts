import { viewBundles, type ViewBundle, type ViewName } from "../views.js";
import { externalize, viewRuntimeKey, type StaticHosting } from "./static-assets.js";

/** The built-in views and the `render_view` runtime as read from @app-mcp/ui and @app-mcp/kit. */
export interface BuiltInFiles {
  /** Single-file form and chart HTML. */
  views: Record<ViewName, string>;
  /** The `render_view` page's script and the modules parts share, with a hash of them all. */
  viewRuntime?: { hash: string; files: Record<string, string> };
}

export interface HostedBuiltIns {
  /** The form and chart views, their scripts and styles moved to hosted files. */
  views: Record<ViewName, ViewBundle>;
  /** Hash of the hosted `render_view` runtime: its files are `v/<hash>/<name>.js`. */
  viewRuntime?: string;
}

/** Puts the built-in views' scripts and styles and the `render_view` runtime into static hosting. */
export async function hostBuiltIns(hosting: StaticHosting, files: BuiltInFiles): Promise<HostedBuiltIns> {
  if (files.viewRuntime)
    for (const [name, source] of Object.entries(files.viewRuntime.files))
      await hosting.store.put(
        viewRuntimeKey(files.viewRuntime.hash, name),
        new TextEncoder().encode(source),
        "text/javascript; charset=utf-8",
      );
  const [form, chart] = await Promise.all([externalize(files.views.form, hosting), externalize(files.views.chart, hosting)]);
  return { views: viewBundles({ form, chart }), ...(files.viewRuntime ? { viewRuntime: files.viewRuntime.hash } : {}) };
}
