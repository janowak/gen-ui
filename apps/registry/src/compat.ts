import type { ComponentManifest } from "@app-mcp/format";

interface ObjectSchema {
  properties?: Record<string, unknown>;
  required?: string[];
}

/** Props changes that break existing callers (the model, messages already rendered): a removed property, or a newly required one. */
export function breakingChanges(previous: ObjectSchema, next: ObjectSchema): string[] {
  const issues: string[] = [];
  const prevProps = Object.keys(previous.properties ?? {});
  const nextProps = new Set(Object.keys(next.properties ?? {}));
  for (const name of prevProps) if (!nextProps.has(name)) issues.push(`removed prop "${name}"`);
  const prevRequired = new Set(previous.required ?? []);
  for (const name of next.required ?? []) if (!prevRequired.has(name)) issues.push(`newly required prop "${name}"`);
  return issues;
}

/**
 * Why a build can't join a line, whose revisions every message rendered on it follows:
 * - a breaking props change: old messages replay props the new build no longer takes;
 * - a new allowed domain: hosts get those with the line's document and may keep them, so the new build
 *   would be blocked from reaching it.
 */
export function lineBreaks(previous: ComponentManifest, next: ComponentManifest): string[] {
  const issues = breakingChanges(previous.props as ObjectSchema, next.props as ObjectSchema);
  for (const key of ["resourceDomains", "connectDomains"] as const) {
    const allowed = new Set(previous.csp?.[key] ?? []);
    for (const origin of next.csp?.[key] ?? []) if (!allowed.has(origin)) issues.push(`new allowed domain ${origin}`);
  }
  return issues;
}
