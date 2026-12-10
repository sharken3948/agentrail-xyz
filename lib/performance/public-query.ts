export function marketQuery(request: Request, keys: readonly string[]) {
  const url = new URL(request.url);
  if (url.search.length > 768) return null;
  const seen = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (!keys.includes(key) || seen.has(key)) return null;
    seen.add(key);
  }
  return url.searchParams;
}
