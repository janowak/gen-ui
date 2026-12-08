import { createHash } from "node:crypto";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import type { UiDocument } from "../views.js";

/**
 * The public files views load. Two kinds of key: content-addressed JS/CSS, which never change, and
 * pointers, which a publish overwrites.
 */
export interface StaticAssetStore {
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<{ body: Uint8Array; contentType: string } | undefined>;
  delete(key: string): Promise<void>;
}

/** `<sha256>.js|css`: a bundle's script or stylesheet, cached for good. */
export const IMMUTABLE_ASSET = /^[a-f0-9]{64}\.(js|css)$/;
/** `p/<workspace id>/<environment>/<component>/<line>.js`: what a line serves in an environment right now. */
export const POINTER_ASSET = /^p\/[a-f0-9-]{36}\/[a-z][a-z0-9]{0,14}\/[a-z][a-z0-9_]{1,40}\/[1-9]\d*\.js$/;

export const pointerKey = (workspaceId: string, environment: string, name: string, line: number) =>
  `p/${workspaceId}/${environment}/${name}/${line}.js`;

/**
 * `e/<workspace id>/<environment>.json`: the environment's manifest, which @app-mcp/sdk reads and serves.
 * Rewritten on every change; readers revalidate it with its ETag.
 */
export const MANIFEST_ASSET = /^e\/[a-f0-9-]{36}\/[a-z][a-z0-9]{0,14}\.json$/;
export const manifestKey = (workspaceId: string, environment: string) => `e/${workspaceId}/${environment}.json`;

/** How long browsers and the edge keep a pointer: a publish reaches every view within this. */
export const POINTER_MAX_AGE = 60;

/**
 * `v/<hash>/<name>.js`: the `render_view` page's script and the modules parts share, from @app-mcp/kit.
 * They import each other by name, so a build keeps its names under a directory named by its hash.
 */
export const VIEW_RUNTIME_ASSET = /^v\/[a-f0-9]{16}\/[A-Za-z0-9_-]+\.js$/;
export const viewRuntimeKey = (hash: string, name: string) => `v/${hash}/${name}`;

/** The name the view page's pointer is kept under: reserved, so no component has it. */
export const VIEW_POINTER = { name: "view", line: 1 };

export function assetKind(key: string): "immutable" | "pointer" | "manifest" | undefined {
  if (IMMUTABLE_ASSET.test(key) || VIEW_RUNTIME_ASSET.test(key)) return "immutable";
  if (POINTER_ASSET.test(key)) return "pointer";
  return MANIFEST_ASSET.test(key) ? "manifest" : undefined;
}

/** The content type an asset key is served with. */
export const assetContentType = (key: string) =>
  key.endsWith(".json")
    ? "application/json; charset=utf-8"
    : key.endsWith(".css")
      ? "text/css; charset=utf-8"
      : "text/javascript; charset=utf-8";

const directory = (hosting: StaticHosting) => new URL(hosting.baseURL.endsWith("/") ? hosting.baseURL : `${hosting.baseURL}/`);

/**
 * The pointer of a line: a script that writes the line's current document, whose scripts and styles are
 * content-addressed files. One small file switches them all together.
 */
export const pointerScript = (html: string) => `document.open();document.write(${JSON.stringify(html)});document.close();\n`;

/**
 * What hosts get for a line's `ui://` resource: a document that only loads the line's pointer. It is the
 * same for every revision of the line, so a copy a host keeps never goes stale.
 */
export function loaderShell(hosting: StaticHosting, key: string): string {
  const url = escape(new URL(key, directory(hosting)).href);
  return `<!doctype html><html><head><meta charset="utf-8"><script src="${url}" crossorigin="anonymous"></script></head><body></body></html>`;
}

/** Points a line at a document: every view on the line shows it within `POINTER_MAX_AGE`. */
export async function writePointer(hosting: StaticHosting, key: string, html: string): Promise<void> {
  await hosting.store.put(key, new TextEncoder().encode(pointerScript(html)), "text/javascript; charset=utf-8");
}

export interface StaticHosting {
  /** Public directory URL. Must remain available for previously published versions. */
  baseURL: string;
  store: StaticAssetStore;
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

/** Move executable inline scripts and styles to immutable objects without changing their bytes. */
export async function externalize(html: string, hosting: StaticHosting): Promise<UiDocument> {
  const base = directory(hosting);
  if (!["https:", "http:"].includes(base.protocol) || base.username || base.password || base.search || base.hash)
    throw new Error("Static asset URL must be an http(s) directory URL without credentials, query or fragment");
  const edits: { start: number; end: number; text: string }[] = [];
  const uploads = new Map<string, { body: Uint8Array; type: string }>();
  function visit(node: DefaultTreeAdapterMap["node"]) {
    if ("tagName" in node) {
      const loc = node.sourceCodeLocation;
      const attr = (name: string) => node.attrs.find((a) => a.name === name)?.value;
      const type = (attr("type") ?? "").trim().toLowerCase();
      const script =
        node.tagName === "script" &&
        !node.attrs.some((a) => a.name === "src") &&
        ["", "module", "text/javascript", "application/javascript"].includes(type);
      const style = node.tagName === "style" && ["", "text/css"].includes(type);
      if ((script || style) && loc?.startTag && loc.endTag) {
        const source = html.slice(loc.startTag.endOffset, loc.endTag.startOffset);
        if (source.trim()) {
          const key = `${digest(source)}.${script ? "js" : "css"}`;
          const url = escape(new URL(key, base).href);
          const integrity = `sha256-${createHash("sha256").update(source).digest("base64")}`;
          uploads.set(key, {
            body: new TextEncoder().encode(source),
            type: script ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8",
          });
          let replacement: string;
          if (script) {
            // Classic external scripts remain parser blocking; module scripts retain module semantics.
            const attrs = node.attrs
              .filter((a) => !["integrity", "crossorigin"].includes(a.name) && (type === "module" || !["async", "defer"].includes(a.name)))
              .map((a) => ` ${a.name}="${escape(a.value)}"`)
              .join("");
            replacement = `<script${attrs} src="${url}" crossorigin="anonymous" integrity="${integrity}"></script>`;
          } else {
            const attrs = node.attrs
              .filter((a) => ["media", "title", "nonce"].includes(a.name))
              .map((a) => ` ${a.name}="${escape(a.value)}"`)
              .join("");
            replacement = `<link rel="stylesheet" href="${url}" crossorigin="anonymous" integrity="${integrity}"${attrs}>`;
          }
          edits.push({ start: loc.startOffset, end: loc.endOffset, text: replacement });
        }
      }
    }
    if ("childNodes" in node) for (const child of node.childNodes) visit(child);
  }
  visit(parse(html, { sourceCodeLocationInfo: true }));
  // Complete every object write before a caller stores the shell or moves an environment pointer.
  for (const [key, asset] of uploads) await hosting.store.put(key, asset.body, asset.type);
  for (const edit of edits.sort((a, b) => b.start - a.start)) html = html.slice(0, edit.start) + edit.text + html.slice(edit.end);
  return { html, ...(uploads.size ? { _meta: { ui: { csp: { resourceDomains: [base.origin] } } } } : {}) };
}

/** Stores a part's module or stylesheet under its content hash and returns the key. */
export async function putPartFile(hosting: StaticHosting, source: string, kind: "js" | "css"): Promise<string> {
  const key = `${digest(source)}.${kind}`;
  await hosting.store.put(
    key,
    new TextEncoder().encode(source),
    kind === "js" ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8",
  );
  return key;
}

/** The absolute URL of an asset key. */
export const assetURL = (hosting: StaticHosting, key: string) => new URL(key, directory(hosting)).href;

/**
 * The response for a stored asset. A manifest carries an ETag of its bytes, so servers polling it get
 * 304 until it changes; everything else is cached by its max age.
 */
export async function assetResponse(
  request: Request,
  asset: { body: Uint8Array; contentType: string },
  kind: "immutable" | "pointer" | "manifest",
): Promise<Response> {
  const headers = assetHeaders(asset.contentType, kind);
  if (kind === "manifest") {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", asset.body));
    const etag = `"${Array.from(digest.subarray(0, 12), (b) => b.toString(16).padStart(2, "0")).join("")}"`;
    headers.ETag = etag;
    if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === "HEAD" ? null : asset.body, { headers });
}

export function assetHeaders(contentType: string, kind: "immutable" | "pointer" | "manifest" = "immutable"): Record<string, string> {
  return {
    "Content-Type": contentType,
    "Cache-Control":
      kind === "immutable"
        ? "public, max-age=31536000, immutable"
        : kind === "pointer"
          ? `public, max-age=${POINTER_MAX_AGE}`
          : "public, no-cache",
    "Access-Control-Allow-Origin": "*",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "X-Content-Type-Options": "nosniff",
  };
}
