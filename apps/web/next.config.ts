import type { NextConfig } from "next";
import path from "node:path";

const nextConfig: NextConfig = {
  // There is a stray lockfile above this repo; pin the workspace root explicitly.
  turbopack: { root: path.join(__dirname, "../..") },
  // Consume the compiled shared package (zod schemas, constants).
  transpilePackages: ["@seatlock/shared"],
};

export default nextConfig;
