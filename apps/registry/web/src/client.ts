import { createAuthClient } from "better-auth/client";

export const authClient = createAuthClient({ baseURL: `${location.origin}/api/auth` });

/** better-auth answers a social sign-in with the provider's URL to go to. */
export function follow(data: unknown): boolean {
  const url = (data as { url?: string } | null)?.url;
  if (url) location.href = url;
  return Boolean(url);
}

export const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
