import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { contentEtag, type RegistryFiles } from "./files.js";

/**
 * Files in a directory. One registry process owns the directory: conditional writes are checked and
 * written under a lock inside this process, and a write lands by rename, so a reader never sees half a file.
 */
export function directoryFiles(directory: string): RegistryFiles {
  const root = resolve(directory);
  const path = (key: string) => {
    const full = resolve(root, key);
    if (!/^[A-Za-z0-9._/-]+$/.test(key) || key.includes("..") || !full.startsWith(root + sep)) throw new Error(`Invalid file key "${key}"`);
    return full;
  };
  const read = (file: string) =>
    readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });

  // Writes to one key run one after another.
  const queues = new Map<string, Promise<unknown>>();
  function locked<T>(key: string, run: () => Promise<T>): Promise<T> {
    const next = (queues.get(key) ?? Promise.resolve()).then(run, run);
    const settled = next.catch(() => {});
    queues.set(key, settled);
    void settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key);
    });
    return next;
  }

  return {
    async get(key) {
      const text = await read(path(key));
      return text === undefined ? undefined : { text, etag: contentEtag(text) };
    },
    async put(key, text, options) {
      const file = path(key);
      return locked(key, async () => {
        if (options && "ifMatch" in options) {
          const current = await read(file);
          if ((current === undefined ? null : contentEtag(current)) !== options.ifMatch) return undefined;
        }
        await mkdir(dirname(file), { recursive: true });
        const temporary = join(dirname(file), `.${randomUUID()}.tmp`);
        await writeFile(temporary, text);
        await rename(temporary, file);
        return contentEtag(text);
      });
    },
    async list(prefix) {
      // The prefix names a directory, or a directory plus the start of a file name.
      const start = prefix.endsWith("/") ? dirname(path(`${prefix}x`)) : dirname(path(prefix));
      const entries = await readdir(start, { recursive: true, withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
        throw error;
      });
      return entries
        .filter((entry) => entry.isFile() && !entry.name.endsWith(".tmp"))
        .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
        .filter((key) => key.startsWith(prefix))
        .sort();
    },
    async delete(key) {
      await rm(path(key), { force: true });
    },
  };
}
