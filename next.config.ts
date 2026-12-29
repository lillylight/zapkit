import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["nostr-tools", "undici"],
};

export default nextConfig;
