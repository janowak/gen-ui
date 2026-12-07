import { appMcp } from "@app-mcp/kit/vite";
import { defineConfig } from "vite";

// Single-file dist/index.html for render_rating, dist/part.js + dist/part.css for views, and
// dist/app-mcp.component.json generated from src/component.ts.
export default defineConfig({ plugins: [appMcp()] });
