import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile, link, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assetKind, type StaticAssetStore } from "./static-assets.js";

/** Only content-addressed JS/CSS keys and pointer keys are accepted, never paths supplied by a publisher. */
export function fileAssetStore(directory: string): StaticAssetStore {
  const path = (key: string) => {
    if (!assetKind(key)) throw new Error("Invalid asset key");
    return join(directory, key);
  };
  return {
    async put(key, body) {
      const destination = path(key);
      await mkdir(dirname(destination), { recursive: true });
      const temporary = join(dirname(destination), `.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, body, { flag: "wx" });
        if (assetKind(key) === "pointer") {
          // A pointer is replaced in one step: a reader gets the old one or the new one.
          await rename(temporary, destination);
          return;
        }
        try {
          await link(temporary, destination);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      } finally {
        await unlink(temporary).catch(() => {});
      }
    },
    async get(key) {
      try {
        return {
          body: await readFile(path(key)),
          contentType: key.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8",
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    async delete(key) {
      await rm(path(key), { force: true });
    },
  };
}
