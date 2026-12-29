import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["@electric-sql/pglite", "nostr-tools", "undici"],
  outputFileTracingRoot: import.meta.dirname,
};

export default nextConfig;
