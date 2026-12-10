import { configuredOrigin, type DeploymentConfig } from "./deployment";

type RequestHeaders = Pick<Headers, "get" | "has">;

const legacyHeaders = [
  "agentrail-gateway-timestamp", "agentrail-gateway-signature", "agentrail-ingress-token", "agentrail-pilot-subject",
];

export function hostedHostAllowed(headers: RequestHeaders, host: string) {
  return headers.get("host") === host && !legacyHeaders.some(name => headers.has(name));
}

export function publicIngressAllowed(headers: RequestHeaders, config: DeploymentConfig) {
  if (config.kind === "hosted") return hostedHostAllowed(headers, config.host);
  return !config.production || /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(headers.get("host") ?? "");
}

export function routedHostAllowed(headers: RequestHeaders) {
  if (process.env.AGENTRAIL_DEPLOYMENT !== "hosted") return true;
  const origin = configuredOrigin();
  return !!origin && hostedHostAllowed(headers, new URL(origin).host);
}
