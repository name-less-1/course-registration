import { cookies } from "next/headers";
import type { User } from "./types";

const API = process.env.API_URL ?? "http://localhost:3001";

async function fetchJson<T>(path: string, cookie?: string): Promise<T | null> {
  try {
    const res = await fetch(`${API}/api/v1${path}`, {
      cache: "no-store",
      headers: cookie ? { cookie } : undefined,
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    // The API being unreachable is a renderable state, not a crash of the shell.
    return null;
  }
}

/** Public read, server-side. The catalogue uses it so the first paint is not a spinner. */
export function serverFetch<T>(path: string): Promise<T | null> {
  return fetchJson<T>(path);
}

/**
 * The same read, keeping the status.
 *
 * A 404 and an unreachable API both mean "no data", but they are not the same page: one
 * is a section that does not exist, the other is a section the server could not tell us
 * about. Collapsing them would let an outage render as a 404.
 */
export async function serverFetchStatus<T>(
  path: string,
): Promise<{ status: number; data: T | null }> {
  try {
    const res = await fetch(`${API}/api/v1${path}`, { cache: "no-store" });
    if (!res.ok) return { status: res.status, data: null };
    return { status: res.status, data: (await res.json()) as T };
  } catch {
    return { status: 0, data: null };
  }
}

/**
 * An access token for this render only.
 *
 * A Server Component cannot set cookies, so a refresh here cannot heal the browser. It
 * exists so navigation does not flicker to "signed out" when the 15-minute access token
 * has expired; the browser's own cookie heals on the first client call, which goes
 * through /auth/refresh inside apiFetch.
 */
async function tokenForRender(): Promise<string | null> {
  const jar = await cookies();

  const access = jar.get("access_token")?.value;
  if (access && (await fetchJson("/auth/me", `access_token=${access}`))) return access;

  const refresh = jar.get("refresh_token")?.value;
  if (!refresh) return null;

  try {
    const res = await fetch(`${API}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { cookie: `refresh_token=${refresh}` },
      cache: "no-store",
    });
    if (!res.ok) return null;
    return ((await res.json()) as { accessToken: string }).accessToken;
  } catch {
    return null;
  }
}

export async function getSession(): Promise<User | null> {
  const token = await tokenForRender();
  if (!token) return null;
  const me = await fetchJson<{ user: User }>("/auth/me", `access_token=${token}`);
  return me?.user ?? null;
}

/** A read that needs the caller's identity (e.g. `/registrations/mine`). */
export async function authedServerFetch<T>(path: string): Promise<T | null> {
  const token = await tokenForRender();
  if (!token) return null;
  return fetchJson<T>(path, `access_token=${token}`);
}
