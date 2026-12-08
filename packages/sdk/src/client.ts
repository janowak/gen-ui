import { MANIFEST_FORMAT, type EnvironmentManifest } from "@app-mcp/format";

export interface AppMcpClientOptions {
  /**
   * The environment manifest: `app-mcp env list` prints it for each environment
   * (`https://<assets>/e/<workspace id>/<environment>.json`), `app-mcp publish --out` writes it under the
   * directory you host, and `app-mcp serve` answers it at `http://localhost:4100/manifest.json`.
   * The URL alone picks the environment; to serve two, connect twice.
   */
  url: string;
  /**
   * When app-mcp's tools are used and the copy is older than this, the manifest is checked in the
   * background: one conditional request, read again only if it changed. Default 60s; 0 checks only on refresh().
   */
  refreshSeconds?: number;
  /** Timeout for reading the manifest. Default 10s. */
  timeoutSeconds?: number;
  fetch?: typeof fetch;
  logger?: Pick<Console, "warn">;
}

export interface AppMcpClient {
  /** Resolves after the first load attempt, successful or not. */
  ready(): Promise<void>;
  /** The current manifest, or undefined if it was never read. */
  manifest(): EnvironmentManifest | undefined;
  /**
   * The environment's MCP instructions (its own, then its workflows without params), for your server's
   * own instructions (`new McpServer(info, { instructions })`). Hosts read them when they connect, so a
   * long-lived server picks up a change at its next start; per-request servers pick it up right away.
   */
  instructions(): string | undefined;
  /** The environment revision the current manifest is at, or undefined before the first load. */
  revision(): number | undefined;
  /**
   * Reads the manifest again if it changed. With `atLeast`, does nothing when this client already has
   * that revision. Concurrent calls share one check.
   */
  refresh(atLeast?: number): Promise<void>;
  /** A host is using app-mcp's tools: an old copy is checked in the background, never delaying the caller. */
  used(): void;
  /** Called when the manifest changes. Returns an unsubscribe function. */
  onChange(listener: () => void): () => void;
  close(): void;
}

function isManifest(value: unknown): value is EnvironmentManifest {
  const m = value as Partial<EnvironmentManifest> | null;
  return (
    !!m &&
    m.format === MANIFEST_FORMAT &&
    typeof m.revision === "number" &&
    Array.isArray(m.tools) &&
    Array.isArray(m.resources) &&
    Array.isArray(m.prompts) &&
    typeof m.lines === "object"
  );
}

/**
 * Reads an environment's manifest and keeps it in memory, so your server lists and runs app-mcp's tools
 * with no round trip and nothing in the call path. The copy is checked in the background when it's used
 * and older than `refreshSeconds`, and right away when app-mcp calls your refresh endpoint (`refreshHandler`).
 * While the manifest can't be read, the last copy keeps serving.
 */
export function connectAppMcp(options: AppMcpClientOptions): AppMcpClient {
  const logger = options.logger ?? console;
  const timeout = (options.timeoutSeconds ?? 10) * 1000;
  const maxAge = (options.refreshSeconds ?? 60) * 1000;
  const doFetch = options.fetch ?? fetch;
  let manifest: EnvironmentManifest | undefined;
  let etag: string | undefined;
  let checkedAt = 0;
  const listeners = new Set<() => void>();

  /** Reads the manifest, sending the ETag it has so "nothing changed" comes back empty (304). */
  async function load(): Promise<void> {
    const res = await doFetch(options.url, {
      headers: { accept: "application/json", ...(manifest && etag ? { "if-none-match": etag } : {}) },
      signal: AbortSignal.timeout(timeout),
    });
    if (res.status === 304) return;
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${options.url}`);
    const next: unknown = await res.json();
    if (!isManifest(next))
      throw new Error(
        `${options.url} is not an app-mcp environment manifest (format ${MANIFEST_FORMAT}); update @app-mcp/sdk if app-mcp is newer`,
      );
    etag = res.headers.get("etag") ?? undefined;
    if (manifest && JSON.stringify(manifest) === JSON.stringify(next)) return;
    manifest = next;
    for (const listener of listeners) listener();
  }

  async function check(): Promise<void> {
    checkedAt = Date.now();
    try {
      await load();
    } catch (error) {
      logger.warn(`[app-mcp] could not read the manifest, keeping the current one: ${error}`);
    }
    // Never loaded (unreachable or wrong URL at start): retry on a timer.
    if (!manifest && maxAge > 0 && !closed) {
      retry = setTimeout(() => void refresh(), maxAge);
      retry.unref?.();
    }
  }

  let retry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let running: Promise<void> | undefined;
  let queued: Promise<void> | undefined;

  function refresh(atLeast?: number): Promise<void> {
    if (atLeast !== undefined && manifest !== undefined && manifest.revision >= atLeast) return Promise.resolve();
    if (!running) {
      running = check().finally(() => {
        running = undefined;
      });
      return running;
    }
    // The running check may have read the manifest before this change: one more check follows it.
    queued ??= running.then(() => {
      queued = undefined;
      return refresh();
    });
    return queued;
  }

  const initial = refresh();

  return {
    ready: () => initial,
    manifest: () => manifest,
    instructions: () => manifest?.instructions,
    revision: () => manifest?.revision,
    refresh,
    used() {
      if (maxAge > 0 && !running && Date.now() - checkedAt > maxAge) void refresh();
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      closed = true;
      clearTimeout(retry);
      listeners.clear();
    },
  };
}
