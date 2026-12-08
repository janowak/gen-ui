import { mkdir, writeFile } from "node:fs/promises";
import { hostBuiltIns } from "@app-mcp/runtime/publish";
import { fileAssetStore, loadBuiltInFiles } from "@app-mcp/runtime/publish/node";
import { PLACEHOLDER_ASSET_URL } from "../src/views.js";

// The deployment includes built-ins as static files: cold isolates never upload them to R2.
const hosting = { baseURL: PLACEHOLDER_ASSET_URL, store: fileAssetStore("dist-static/assets") };
const builtIns = await hostBuiltIns(hosting, await loadBuiltInFiles());
await mkdir("dist-static", { recursive: true });
await writeFile("dist-static-views.txt", JSON.stringify(builtIns));
