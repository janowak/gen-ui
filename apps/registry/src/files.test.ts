import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, describe, expect, it } from "vitest";
import { directoryFiles } from "@app-mcp/runtime/publish/node";
import { FileConflict, memoryFiles, r2Files, readJson, update, type R2Bucket, type RegistryFiles } from "@app-mcp/runtime/publish";

const cleanup: (() => Promise<unknown>)[] = [];
afterAll(() => Promise.all(cleanup.map((run) => run())));

/** Every place the registry keeps files, behind the same contract. */
const stores: Record<string, () => Promise<RegistryFiles>> = {
  memory: async () => memoryFiles(),
  directory: async () => {
    const directory = await mkdtemp(join(tmpdir(), "app-mcp-files-"));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    return directoryFiles(directory);
  },
  r2: async () => {
    const miniflare = new Miniflare(convertV4MiniflareOptions({ modules: true, script: "export default {}", r2Buckets: ["FILES"] }));
    cleanup.push(() => miniflare.dispose());
    return r2Files((await miniflare.getR2Bucket("FILES")) as unknown as R2Bucket);
  },
};

describe.each(Object.entries(stores))("%s files", (_name, open) => {
  it("reads back what was written, with an etag that follows the content", async () => {
    const files = await open();
    expect(await files.get("w/a/environments/prod.json")).toBeUndefined();
    const etag = await files.put("w/a/environments/prod.json", '{"revision":1}');
    expect(await files.get("w/a/environments/prod.json")).toEqual({ text: '{"revision":1}', etag });
    expect(await files.put("w/a/environments/prod.json", '{"revision":2}')).not.toBe(etag);
  });

  it("writes conditionally: only when the file is as it was read, or still absent", async () => {
    const files = await open();
    const key = "w/a/components/rating.json";
    const first = await files.put(key, "one", { ifMatch: null });
    expect(first).toBeDefined();
    // Someone created it meanwhile.
    expect(await files.put(key, "mine", { ifMatch: null })).toBeUndefined();
    const second = await files.put(key, "two", { ifMatch: first });
    expect(second).toBeDefined();
    // Someone changed it meanwhile.
    expect(await files.put(key, "stale", { ifMatch: first })).toBeUndefined();
    expect((await files.get(key))!.text).toBe("two");
    // A file that isn't there matches no etag.
    expect(await files.put("w/a/components/none.json", "x", { ifMatch: second })).toBeUndefined();
  });

  it("lists by prefix and deletes", async () => {
    const files = await open();
    await files.put("w/a/components/rating.json", "1");
    await files.put("w/a/components/poll.json", "1");
    await files.put("w/a/environments/prod.json", "1");
    await files.put("w/ab/components/other.json", "1");
    expect(await files.list("w/a/components/")).toEqual(["w/a/components/poll.json", "w/a/components/rating.json"]);
    expect(await files.list("w/a/")).toHaveLength(3);
    expect(await files.list("w/none/")).toEqual([]);
    await files.delete("w/a/components/poll.json");
    await files.delete("w/a/components/poll.json");
    expect(await files.list("w/a/components/")).toEqual(["w/a/components/rating.json"]);
  });

  it("loses no update when writers race: each one reads again and retries", async () => {
    const files = await open();
    const key = "w/a/components/log.json";
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        update<{ records: number[] }>(files, key, (current) => ({
          next: { records: [...(current?.records ?? []), i] },
          result: undefined,
        })),
      ),
    );
    expect((await readJson<{ records: number[] }>(files, key))!.records.sort()).toEqual([0, 1, 2, 3, 4]);
  });
});

it("gives up, saying so, when a file keeps changing under a writer", async () => {
  const files = memoryFiles();
  let n = 0;
  await expect(
    update<{ n: number }>(files, "k", async () => {
      await files.put("k", JSON.stringify({ n: n++ }));
      return { next: { n: -1 }, result: undefined };
    }),
  ).rejects.toBeInstanceOf(FileConflict);
});

it("keeps directory keys inside the directory", async () => {
  const directory = await mkdtemp(join(tmpdir(), "app-mcp-files-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const files = directoryFiles(directory);
  await expect(files.get("../secret")).rejects.toThrow("Invalid file key");
  await expect(files.put("w/../../x", "1")).rejects.toThrow("Invalid file key");
});
