import type { NextConfig } from "next";
import path from "node:path";

/**
 * The API is proxied through this origin instead of being called cross-origin.
 *
 * Session cookies are httpOnly and `sameSite=lax`, so a browser talking to :3001
 * directly would be one deployment mistake away from silently dropping them. Through
 * the rewrite the cookie is first-party, the client uses relative paths, and there is
 * no CORS to configure wrong.
 *
 * k6 and the invariant suite still hit :3001 directly — the load numbers must measure
 * the API, not the Next server.
 */
const API_URL = process.env.API_URL ?? "http://localhost:3001";

const nextConfig: NextConfig = {
  // There is a stray lockfile above this repo; pin the workspace root explicitly.
  turbopack: { root: path.join(__dirname, "../..") },
  // The Playwright suite drives the app over 127.0.0.1 rather than `localhost` (Windows
  // resolves `localhost` to ::1 first and the dev server binds IPv4 only).
  allowedDevOrigins: ["127.0.0.1"],
  // Consume the compiled shared package (zod schemas, constants).
  transpilePackages: ["@seatlock/shared"],
  // The floating "N" badge is a development affordance that sits on top of the product
  // in every screenshot and demo. Errors still reach the console without it.
  devIndicators: false,
  async rewrites() {
    return [
      {
        source: "/api/v1/:path*",
        destination: `${API_URL}/api/v1/:path*`,
      },
    ];
  },
};

export default nextConfig;
