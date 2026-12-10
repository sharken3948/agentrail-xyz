import { formatEther, formatUnits, type Hash } from "viem";
import type { Classification } from "@/lib/b20/classification";
import { poolVenue, settlement } from "@/lib/b20/venues";

const explorer = "https://basescan.org";

function signed(value: bigint) {
  return value > 0 ? `+${value}` : String(value);
}

const labels = {
  buy: "Verified BUY",
  sell: "Verified SELL",
  transfer: "Transfer only",
  unclassified: "Unclassified",
};

export function TradeEvidenceInspector({ result, hash, transferIndex, executionFee, l1Fee, registered = false }: {
  result: Classification;
  hash: Hash;
  transferIndex: number;
  executionFee: bigint | null;
  l1Fee: bigint | null;
  registered?: boolean;
}) {
  const events = `${explorer}/tx/${hash}#eventlog`;
  const verified = result.kind === "buy" || result.kind === "sell";

  return <details className="trade-inspector">
    <summary className="flex flex-wrap items-center gap-2">
      <strong>Trade Evidence Inspector</strong>
      <span className={verified ? "status status-wallet-verified" : "status status-pending"}>{labels[result.kind]}</span>
    </summary>
    <p>{result.reason}</p>
    <dl>
      <dt>Observed transfer</dt><dd><a className="identity-link" href={events}>Receipt log {transferIndex}</a></dd>
      {verified && <>
        <dt>Venue</dt><dd>{poolVenue(result.factory)} · <a className="identity-link" href={`${explorer}/address/${result.pool}`}>Pool</a> · <a className="identity-link" href={`${explorer}/address/${result.factory}#readContract`}>Factory</a> · Tick spacing {result.spacing}</dd>
        <dt>Net wallet settlement</dt><dd>{result.kind === "buy" ? "Paid " : "Received "}{formatUnits(result.settlementRaw, settlement.decimals)} <a className="identity-link" href={`${explorer}/token/${settlement.address}`}>{settlement.symbol}</a> ({String(result.settlementRaw)} base units)</dd>
        <dt>{result.route ? "Pool swap caller" : "Router call"}</dt><dd><a className="identity-link" href={`${explorer}/address/${result.router}#code`}>{result.route ? result.router : result.method}</a></dd>
        <dt>Wallet attribution</dt><dd>{result.route?.attribution.kind === "user-operation" ? "Successful, isolated ERC-4337 operation and matching settlement" : "Transaction sender and matching wallet settlement"}</dd>
        {result.route?.attribution.kind === "user-operation" && <>
          <dt>EntryPoint target</dt><dd><a className="identity-link" href={`${explorer}/address/${result.route.attribution.entryPoint}`}>{result.route.attribution.entryPoint}</a></dd>
          <dt>UserOperation</dt><dd><a className="identity-link" href={events}>{result.route.attribution.hash}</a> · Logs {result.route.attribution.startIndex}–{result.route.attribution.index}</dd>
          <dt>Operation gas cost</dt><dd>{formatEther(result.route.attribution.gasCost)} ETH · Paymaster {result.route.attribution.paymaster}</dd>
        </>}
        <dt>Signed pool deltas</dt><dd>B20 {signed(result.poolDeltas.stock)} · USDC {signed(result.poolDeltas.usdc)} base units</dd>
        <dt>Supporting events</dt><dd><a className="identity-link" href={events}>Swap log {result.swapIndex}</a> · <a className="identity-link" href={events}>Settlement transfer log {result.settlementIndex}</a></dd>
      </>}
      <dt>L2 execution fee</dt><dd>{executionFee === null ? "Unavailable" : `${formatEther(executionFee)} ETH`}</dd>
      <dt>L1 data fee</dt><dd>{l1Fee === null ? "Unavailable" : `${formatEther(l1Fee)} ETH`}</dd>
    </dl>
    <p>L2 and L1 fees shown are transaction-level components. Operation gas cost, when shown, comes from the EntryPoint event. {registered ? "ERC-8004 identifies the wallet associated at the registry lookup block." : "This lookup establishes address-level evidence only."} Autonomous AI initiation is unverified.</p>
  </details>;
}
