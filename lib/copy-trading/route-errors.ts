// Web-only: a safe one-line description of an error the copy API turns into a 503.
// Keeps the error class name and a short message. URLs (which may carry provider keys), addresses,
// hashes and other long hex are removed, and the message is capped at 200 characters.
export function describeRouteError(error: unknown) {
  const name = error instanceof Error ? error.constructor.name || error.name : typeof error;
  const raw = error instanceof Error ? (error as Error & { shortMessage?: string }).shortMessage || error.message : String(error);
  const message = raw
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[url]")
    .replace(/0x[0-9a-f]{8,}/gi, "[hex]")
    .replace(/[0-9a-f]{32,}/gi, "[hex]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return { error: name, message };
}
