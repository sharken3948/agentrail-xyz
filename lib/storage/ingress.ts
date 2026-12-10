import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";
import { createAdmission } from "./admission";
import type { AtomicStore } from "./atomic";
import type { BetaFeatures, DeploymentConfig, PilotCredential } from "./deployment";
import { publicIngressAllowed } from "./request-boundary";
import { deployment, pilot } from "./runtime";

type HeadersLike = Pick<Headers, "get" | "has">;
type HostedConfig = Extract<DeploymentConfig, { kind: "hosted" }>;
const sessionName = "__Host-agentrail-pilot";
const sessionSeconds = 3600;
const principalPattern = "[a-z][a-z0-9-]{2,39}";
const credentialPattern = new RegExp("^(" + principalPattern + ")\\.([0-9a-f]{64})$");
const sessionPattern = new RegExp("^(" + principalPattern + ")\\.([0-9]{10})\\.([0-9a-f]{64})$");

function equalHex(left: string, right: string) {
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function identifyCredential(credential: string, config: HostedConfig) {
  const match = credentialPattern.exec(credential);
  if (!match) return null;
  const pilot = config.pilotKeys.get(match[1]);
  return pilot && equalHex(match[2], pilot.key) ? { principal: match[1], pilot } : null;
}

function sessionSignature(config: HostedConfig, principal: string, pilot: PilotCredential, expires: string) {
  return createHmac("sha256", Buffer.from(pilot.key, "hex"))
    .update(["agentrail-pilot-session-v2", config.origin, principal, expires, ...pilot.capabilities].join("\n")).digest("hex");
}

export function pilotSession(credential: string, config: HostedConfig, now = Date.now()) {
  const identified = identifyCredential(credential, config);
  if (!identified) return null;
  const { principal, pilot } = identified;
  const expires = String(Math.floor(now / 1000) + sessionSeconds);
  const signature = sessionSignature(config, principal, pilot, expires);
  const cookie = `${sessionName}=${principal}.${expires}.${signature}; Path=/; Max-Age=${sessionSeconds}; Secure; HttpOnly; SameSite=Strict`;
  return { principal, cookie };
}

export function pilotPrincipal(headers: HeadersLike, config: DeploymentConfig, now = Date.now()): string | null {
  if (!publicIngressAllowed(headers, config)) return null;
  if (config.kind === "local") return "local";
  const authorization = headers.get("authorization");
  if (authorization !== null) {
    return authorization.startsWith("Bearer ") ? identifyCredential(authorization.slice(7), config)?.principal ?? null : null;
  }
  const cookies = (headers.get("cookie") ?? "").split(";").map(cookie => cookie.trim())
    .filter(cookie => cookie.startsWith(sessionName + "="));
  if (cookies.length !== 1) return null;
  const match = sessionPattern.exec(cookies[0].slice(sessionName.length + 1));
  if (!match || Number(match[2]) <= Math.floor(now / 1000)) return null;
  const pilot = config.pilotKeys.get(match[1]);
  return pilot && equalHex(match[3], sessionSignature(config, match[1], pilot, match[2])) ? match[1] : null;
}

export function pilotAuthorization(headers: HeadersLike, config: DeploymentConfig) {
  const principal = pilotPrincipal(headers, config);
  if (!principal) return null;
  if (config.kind === "local") return { principal, features: config.features };
  const capabilities = config.pilotKeys.get(principal)!.capabilities;
  const allowed = (feature: keyof BetaFeatures) => config.features[feature] && capabilities.includes(feature);
  return { principal, features: {
    liveScans: allowed("liveScans"),
    reportGeneration: allowed("reportGeneration"),
    walletSigning: allowed("walletSigning"),
    identityPublication: allowed("identityPublication"),
  } };
}

export function admitPilot(principal: string, store: AtomicStore = pilot.store) {
  return createAdmission(store, "pilot:" + principal, { requestsPerMinute: 30, concurrency: 4, leaseMs: 50_000 })();
}

export function ingressFailure(status: number, code: string, message: string, retry?: number) {
  return Response.json({ error: { code, message } }, {
    status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      ...(retry !== undefined && { "Retry-After": String(retry) }) },
  });
}

export function requirePilotIngress(handler: (request: Request, access?: BetaFeatures) => Promise<Response>,
  feature: keyof BetaFeatures, config: DeploymentConfig = deployment, store: AtomicStore = pilot.store) {
  return async (request: Request) => {
    if (!publicIngressAllowed(request.headers, config)) {
      return ingressFailure(403, "PILOT_ACCESS_REQUIRED", "Use the canonical Agentrail origin.");
    }
    if (!config.features[feature]) {
      return ingressFailure(503, "BETA_FEATURE_DISABLED", "This feature is unavailable in the public beta.");
    }
    if (config.kind === "local") return handler(request);
    const authorization = pilotAuthorization(request.headers, config);
    if (!authorization?.features[feature]) {
      return ingressFailure(403, "PILOT_ACCESS_REQUIRED", "An Agentrail pilot credential with this capability is required.");
    }
    const origin = request.headers.get("origin");
    if ((origin !== null || !request.headers.has("authorization") && request.method !== "GET") && origin !== config.origin) {
      return ingressFailure(403, "PILOT_ACCESS_REQUIRED", "Use the canonical Agentrail origin.");
    }
    const slot = await admitPilot(authorization.principal, store).catch(() => null);
    if (!slot) return ingressFailure(503, "PILOT_UNAVAILABLE", "Pilot admission is unavailable.");
    if (!slot.release) return ingressFailure(429, "PILOT_RATE_LIMITED", "Pilot limit reached.", slot.retry);
    try {
      return await handler(request, authorization.features);
    } finally {
      await slot.release().catch(() => {});
    }
  };
}
