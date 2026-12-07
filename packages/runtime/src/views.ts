import { createHash } from "node:crypto";
import { VIEW_PARTS_ELEMENT, VIEW_SHARED_MODULES, VIEW_SHELL_MODULE, type ViewPartTable } from "@app-mcp/format";

export type ViewName = "form" | "chart";

export interface UiDocument {
  html: string;
  _meta?: Record<string, unknown>;
}

export type UiBundle = string | UiDocument;
export const document = (value: UiBundle): UiDocument => (typeof value === "string" ? { html: value } : value);

export interface ViewBundle extends UiDocument {
  name: ViewName;
  html: string;
  /** Content hash; part of the `ui://` URI so hosts never serve a stale cached bundle. */
  hash: string;
  uri: string;
}

export const contentHash = (html: string) => createHash("sha256").update(html).digest("hex").slice(0, 16);

export function bundle(name: ViewName, value: UiBundle): ViewBundle {
  const doc = document(value);
  const hash = contentHash(doc._meta ? JSON.stringify(doc) : doc.html);
  return { name, ...doc, hash, uri: `ui://app-mcp/${name}/${hash}` };
}

/** The built-in form and chart views with their `ui://` URIs, from the HTML in @app-mcp/ui. */
export function viewBundles(html: Record<ViewName, UiBundle>): Record<ViewName, ViewBundle> {
  return { form: bundle("form", html.form), chart: bundle("chart", html.chart) };
}

export interface ViewDocumentOptions {
  /** Directory URL of the view shell and the shared modules (`@app-mcp/kit`'s dist/view), ending in `/`. */
  shared: string;
  /** Every part the view can load, with absolute URLs. */
  parts: ViewPartTable;
}

const inline = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");
const attribute = (value: string) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

/**
 * The page behind `render_view`: an import map that points what parts share at one copy each, the
 * table of parts it may load, and the shell script that draws them. Small, and the same whatever
 * the model composes, since parts load on first use.
 */
export function viewDocument({ shared, parts }: ViewDocumentOptions): UiDocument {
  const imports = Object.fromEntries(
    Object.entries(VIEW_SHARED_MODULES).map(([specifier, file]) => [specifier, new URL(file, shared).href]),
  );
  const origins = [
    ...new Set(
      [shared, ...Object.values(parts).flatMap((part) => [part.js, ...(part.css ? [part.css] : [])])].map((url) => new URL(url).origin),
    ),
  ];
  const html = [
    `<!doctype html><html><head><meta charset="utf-8">`,
    `<style>:root{color-scheme:light dark}html,body{margin:0;background:transparent;font-family:var(--font-sans,system-ui,sans-serif);font-size:14px;line-height:1.5;color:var(--color-text-primary,light-dark(#141413,#faf9f5))}`,
    `#view{display:flex;flex-direction:column;gap:12px;padding:1px}#status{margin:0;font-size:13px;white-space:pre-wrap;color:var(--color-text-secondary,#737373)}#status:empty{display:none}</style>`,
    `<script type="importmap">${inline({ imports })}</script>`,
    `<script type="application/json" id="${VIEW_PARTS_ELEMENT}">${inline(parts)}</script>`,
    `<script type="module" crossorigin="anonymous" src="${attribute(new URL(VIEW_SHELL_MODULE, shared).href)}"></script>`,
    `</head><body><main id="view"></main><p id="status"></p></body></html>`,
  ].join("");
  // Scripts and styles load from where the parts are served; a part's styles are fetched, hence connectDomains.
  return { html, _meta: { ui: { csp: { resourceDomains: origins, connectDomains: origins } } } };
}
