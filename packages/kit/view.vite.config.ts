import { createRequire } from "node:module";
import { VIEW_SHARED_MODULES, VIEW_SHELL_MODULE } from "@app-mcp/format";
import { defineConfig, type Plugin } from "vite";

/**
 * The page behind `render_view` and the modules its parts share, as ES modules in dist/view: the
 * shell, and one entry per specifier in `VIEW_SHARED_MODULES`. Built together, so React, zod and the
 * kit exist once however they are reached. A view's import map points part imports at these files.
 */

const require = createRequire(import.meta.url);
const entryName = (file: string) => file.replace(/\.js$/, "");

/** Ours, built from source. Everything else in `VIEW_SHARED_MODULES` is a package re-exported as is. */
const SOURCES: Record<string, string> = { "@app-mcp/kit": "src/index.ts", "@app-mcp/kit/react": "src/react.ts" };
const PREFIX = "virtual:app-mcp-shared/";

/**
 * Re-exports a package under its own specifier. CommonJS packages (React) have no static exports, so
 * their names are read here and exported one by one.
 */
function shared(): Plugin {
  return {
    name: "app-mcp:shared",
    // Vite resolves lib entries against the root, so the prefix may sit behind a directory.
    resolveId: (id) => (id.includes(PREFIX) ? `\0${id.slice(id.indexOf(PREFIX))}` : undefined),
    load(id) {
      if (!id.startsWith(`\0${PREFIX}`)) return;
      const specifier = id.slice(PREFIX.length + 1);
      if (specifier === "zod") return `export * from "zod";\nexport { z as default } from "zod";\n`;
      const names = Object.keys(require(specifier) as object).filter((name) => name !== "default" && /^[A-Za-z_$][\w$]*$/.test(name));
      return [
        `import * as module from ${JSON.stringify(specifier)};`,
        `export default module.default ?? module;`,
        `export const { ${names.join(", ")} } = module;`,
      ].join("\n");
    },
  };
}

export default defineConfig({
  plugins: [shared()],
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    outDir: "dist/view",
    emptyOutDir: true,
    copyPublicDir: false,
    target: "es2022",
    lib: {
      entry: {
        [entryName(VIEW_SHELL_MODULE)]: "src/shell/main.ts",
        ...Object.fromEntries(
          Object.entries(VIEW_SHARED_MODULES).map(([specifier, file]) => [entryName(file), SOURCES[specifier] ?? `${PREFIX}${specifier}`]),
        ),
      },
      formats: ["es"],
      fileName: (_format, name) => `${name}.js`,
    },
    rollupOptions: { output: { chunkFileNames: "chunk-[hash].js" } },
  },
});
