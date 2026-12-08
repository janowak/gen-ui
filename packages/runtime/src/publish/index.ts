// Publishing into registry files and static hosting: shared by the registry and `app-mcp publish --out`.
// Runtime-neutral: Node and Workers both use it.
export { lineBreaks, breakingChanges } from "./compat.js";
export { FileConflict, memoryFiles, r2Files, readJson, update, type R2Bucket, type RegistryFiles } from "./files.js";
export { hostBuiltIns, type BuiltInFiles, type HostedBuiltIns } from "./hosting.js";
export {
  checkInstructions,
  currentLine,
  PublishError,
  Publisher,
  servedParts,
  toCatalog,
  type ComponentSummary,
  type EnvironmentChange,
  type EnvironmentFile,
  type PartKeys,
  type PublishLimits,
  type PublishOptions,
  type PublisherOptions,
  type PublishResult,
  type ServedComponent,
  type ServedLine,
} from "./publisher.js";
export {
  assetContentType,
  assetHeaders,
  assetKind,
  assetResponse,
  assetURL,
  externalize,
  IMMUTABLE_ASSET,
  loaderShell,
  MANIFEST_ASSET,
  manifestKey,
  POINTER_ASSET,
  POINTER_MAX_AGE,
  pointerKey,
  pointerScript,
  putPartFile,
  VIEW_POINTER,
  VIEW_RUNTIME_ASSET,
  viewRuntimeKey,
  writePointer,
  type StaticAssetStore,
  type StaticHosting,
} from "./static-assets.js";
