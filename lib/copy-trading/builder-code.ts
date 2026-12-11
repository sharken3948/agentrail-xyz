import { Attribution } from "ox/erc8021";
import type { Hex } from "viem";

// Base Builder Code attribution (ERC-8021). The code is read from AGENTRAIL_BUILDER_CODE on the
// server only. Missing, empty or malformed values mean no suffix, so calldata stays unchanged.
// The suffix is inert trailing bytes: ABI decoders and the called contracts ignore it.
const codePattern = /^[A-Za-z0-9_-]{1,64}$/;
const marker = Attribution.ercSuffix.slice(2).toLowerCase();

export function builderCode(value = typeof process === "undefined" ? undefined : process.env.AGENTRAIL_BUILDER_CODE) {
  const code = value?.trim();
  return code && codePattern.test(code) ? code : null;
}

export function hasAttribution(data: Hex) {
  return data.toLowerCase().endsWith(marker);
}

export function withBuilderSuffix(data: Hex, code = builderCode()): Hex {
  if (!code || hasAttribution(data)) return data;
  return (data + Attribution.toDataSuffix({ codes: [code] }).slice(2)) as Hex;
}

// Removes one schema-0 ERC-8021 suffix, if present. Anything else is returned unchanged.
export function withoutBuilderSuffix(data: Hex): Hex {
  if (!hasAttribution(data)) return data;
  let parsed;
  try { parsed = Attribution.fromData(data); } catch { return data; }
  if (!parsed || parsed.id !== 0) return data;
  const suffix = Attribution.toDataSuffix({ codes: parsed.codes }).slice(2).toLowerCase();
  const lower = data.toLowerCase();
  return lower.endsWith(suffix) ? lower.slice(0, lower.length - suffix.length) as Hex : data;
}

// The same call, allowing only an ERC-8021 attribution suffix as the difference.
export function sameCallIgnoringAttribution(expected: Hex, actual: Hex) {
  return expected.toLowerCase() === actual.toLowerCase() ||
    withoutBuilderSuffix(expected).toLowerCase() === withoutBuilderSuffix(actual).toLowerCase();
}
