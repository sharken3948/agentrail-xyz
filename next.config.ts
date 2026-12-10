import type { NextConfig } from "next";
import { PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER } from "next/constants";
import { deploymentConfig } from "./lib/storage/deployment";

export default function nextConfig(phase: string): NextConfig {
  const production = phase === PHASE_PRODUCTION_BUILD || phase === PHASE_PRODUCTION_SERVER;
  const deployment = deploymentConfig(production ? { ...process.env, NODE_ENV: "production" } : process.env);
  if (deployment.kind !== "hosted") return {};
  return {
    logging: { incomingRequests: false, fetches: { fullUrl: false } },
    async headers() {
      return [{ source: "/:path*", headers: [{ key: "Referrer-Policy", value: "no-referrer" }] }];
    },
  };
}
