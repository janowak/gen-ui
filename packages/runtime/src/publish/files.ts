import { createHash } from "node:crypto";

/**
 * Where the registry keeps what it publishes: bundles, component logs and each environment's catalog, as
 * JSON files. A disk directory on Node, an R2 bucket on Cloudflare, memory in tests. The database keeps
 * only accounts and access.
 *
 * Files that change (logs, catalogs) are written with `ifMatch`, the etag they were read with: the write
 * goes through only if nobody wrote in between, and the caller reads again and retries otherwise.
 */
export interface RegistryFiles {
  get(key: string): Promise<{ text: string; etag: string } | undefined>;
  /**
   * Writes the file and returns its new etag. With `ifMatch`, only if the file still has that etag
   * (`null`: only if it doesn't exist yet); returns undefined when it changed meanwhile.
   */
  put(key: string, text: string, options?: { ifMatch?: string | null }): Promise<string | undefined>;
  /** Keys under a prefix. */
  list(prefix: string): Promise<string[]>;
  delete(key: string): Promise<void>;
}

/** Thrown when a file kept changing under a writer: several retries all lost. */
export class FileConflict extends Error {
  constructor(key: string) {
    super(`${key} kept changing while it was being written`);
  }
}

const ATTEMPTS = 6;

/**
 * Reads a JSON file, changes it and writes it back, again from the start whenever someone else wrote in
 * between. `change` returns the new content, or undefined to leave the file as it is.
 */
export async function update<T, R = void>(
  files: RegistryFiles,
  key: string,
  change: (current: T | undefined) => Promise<{ next?: T; result: R }> | { next?: T; result: R },
): Promise<R> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const file = await files.get(key);
    const { next, result } = await change(file ? (JSON.parse(file.text) as T) : undefined);
    if (next === undefined) return result;
    if ((await files.put(key, JSON.stringify(next), { ifMatch: file?.etag ?? null })) !== undefined) return result;
  }
  throw new FileConflict(key);
}

export async function readJson<T>(files: RegistryFiles, key: string): Promise<T | undefined> {
  const file = await files.get(key);
  return file ? (JSON.parse(file.text) as T) : undefined;
}

export const contentEtag = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

/** Files in memory: tests, and registries embedded without a place to keep them. */
export function memoryFiles(): RegistryFiles {
  const entries = new Map<string, string>();
  return {
    async get(key) {
      const text = entries.get(key);
      return text === undefined ? undefined : { text, etag: contentEtag(text) };
    },
    async put(key, text, options) {
      if (options && "ifMatch" in options) {
        const current = entries.get(key);
        const etag = current === undefined ? null : contentEtag(current);
        if (etag !== options.ifMatch) return undefined;
      }
      entries.set(key, text);
      return contentEtag(text);
    },
    async list(prefix) {
      return [...entries.keys()].filter((key) => key.startsWith(prefix)).sort();
    },
    async delete(key) {
      entries.delete(key);
    },
  };
}

/** The part of an R2 bucket binding the registry uses. */
export interface R2Bucket {
  get(key: string): Promise<{
    text(): Promise<string>;
    arrayBuffer(): Promise<ArrayBuffer>;
    etag: string;
    httpMetadata?: { contentType?: string };
  } | null>;
  put(
    key: string,
    body: string | Uint8Array,
    options?: { onlyIf?: { etagMatches?: string } | Headers; httpMetadata?: { contentType?: string } },
  ): Promise<{ etag: string } | null>;
  list(options: { prefix: string; cursor?: string }): Promise<{ objects: { key: string }[]; truncated: boolean; cursor?: string }>;
  delete(key: string): Promise<void>;
}

/** Files in an R2 bucket, under `prefix` so they can share a bucket with the public assets. */
export function r2Files(bucket: R2Bucket, prefix = "registry/"): RegistryFiles {
  return {
    async get(key) {
      const object = await bucket.get(prefix + key);
      return object ? { text: await object.text(), etag: object.etag } : undefined;
    },
    async put(key, text, options) {
      const onlyIf =
        options && "ifMatch" in options
          ? options.ifMatch === null
            ? new Headers({ "If-None-Match": "*" })
            : { etagMatches: options.ifMatch }
          : undefined;
      const written = await bucket.put(prefix + key, text, {
        httpMetadata: { contentType: "application/json" },
        ...(onlyIf ? { onlyIf } : {}),
      });
      return written?.etag;
    },
    async list(under) {
      const keys: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await bucket.list({ prefix: prefix + under, cursor });
        keys.push(...page.objects.map((o) => o.key.slice(prefix.length)));
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
      return keys.sort();
    },
    async delete(key) {
      await bucket.delete(prefix + key);
    },
  };
}
