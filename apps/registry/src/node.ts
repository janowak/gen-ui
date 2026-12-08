// @app-mcp/registry on Node: the shared registry plus the Node pieces main.ts uses, for tests and embedding.
export {
  createRegistryApp,
  Store,
  RegistryError,
  type Assets,
  type Database,
  type Refresher,
  type RegistryAppOptions,
  type Scope,
} from "./app.js";
export { enableAccounts } from "./accounts.js";
export { loadAssets } from "./assets-node.js";
export { authConfigFromEnv, type AuthConfig } from "./auth.js";
export { openDatabase } from "./db-node.js";
