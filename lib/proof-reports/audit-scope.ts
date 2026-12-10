import type { Address } from "viem";
import { findB20Asset } from "../b20/assets";
import type { AuditSelection } from "../performance/analytics";
import { parseBaseAddress } from "../wallets/model";
import { proofReportPath } from "./contract";

const blockPattern = /^(?:0|[1-9][0-9]{0,13})$/;

export function parseAuditSelection(asset: unknown, from: unknown, to: unknown): AuditSelection | null {
  const address = parseBaseAddress(asset);
  const token = address && findB20Asset(address);
  if (!token || typeof from !== "string" || typeof to !== "string" || !blockPattern.test(from) || !blockPattern.test(to)) return null;
  const start = BigInt(from);
  const end = BigInt(to);
  return start <= end ? { asset: token, from: start, to: end } : null;
}

export function auditReportQuery(wallet: Address, selection: AuditSelection) {
  return { wallet, source: "audit", asset: selection.asset.address, from: String(selection.from), to: String(selection.to) };
}

export function auditTradeReportHref(wallet: Address, { asset, block }: { asset: AuditSelection["asset"]; block: bigint }) {
  return { pathname: proofReportPath, query: auditReportQuery(wallet, { asset, from: block, to: block }) };
}
