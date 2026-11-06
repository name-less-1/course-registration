export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    super(`API ${status}`);
    this.name = "ApiError";
  }
}

const BASE = "/api/v1";

async function readBody(res: Response): Promise<unknown> {
  const type = res.headers.get("content-type") ?? "";
  if (!type.includes("application/json")) return await res.text();
  return await res.json().catch(() => null);
}

/**
 * One client-side call path for the whole app.
 *
 * `credentials: "same-origin"` and relative URLs are only enough because the API is
 * proxied through this origin (next.config.ts). The 401 branch is the access-token
 * lifetime: the browser cannot read an httpOnly cookie, so the only way to recover a
 * 15-minute token is to ask the API for a new one and retry. Retrying a POST is safe
 * because claims carry an idempotency key.
 */
export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const request = async () =>
    fetch(`${BASE}${path}`, {
      credentials: "same-origin",
      ...init,
      headers: {
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    });

  let res = await request();

  if (res.status === 401 && !path.startsWith("/auth/")) {
    const refreshed = await fetch(`${BASE}/auth/refresh`, {
      method: "POST",
      credentials: "same-origin",
    });
    if (refreshed.ok) res = await request();
  }

  if (!res.ok) throw new ApiError(res.status, await readBody(res));
  return (await readBody(res)) as T;
}

export function postJson<T>(path: string, body: unknown): Promise<T> {
  return apiFetch<T>(path, { method: "POST", body: JSON.stringify(body) });
}
