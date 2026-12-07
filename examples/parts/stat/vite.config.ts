import { appMcp } from "@app-mcp/kit/vite";
import { defineConfig } from "vite";

// No index.html: this component is only a part. Builds dist/part.js, dist/part.css and the manifest.
export default defineConfig({ plugins: [appMcp()] });
