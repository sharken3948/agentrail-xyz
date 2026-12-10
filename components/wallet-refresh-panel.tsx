import { UtcTime } from "@/components/b20-wallet-profile";
import type { PublicRefresh } from "@/lib/wallet-refresh/model";

const numbers = new Intl.NumberFormat("en-US");

function quantity(raw: string, decimals: number) {
  if (decimals === 0) return numbers.format(BigInt(raw));
  const digits = raw.padStart(decimals + 1, "0");
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return numbers.format(BigInt(digits.slice(0, -decimals))) + (fraction ? "." + fraction : "");
}

function usdc(raw: string | null) {
  if (raw === null) return "Unavailable";
  const [numerator, denominator] = raw.split("/");
  const exact = BigInt(numerator);
  const divisor = BigInt(denominator ?? "1");
  const units = exact / divisor;
  const negative = exact < BigInt(0);
  return `${exact % divisor !== BigInt(0) ? "≈ " : ""}${negative ? "−" : ""}${quantity(String(negative ? -units : units), 6)} USDC`;
}

export function WalletRefreshPanel({ result }: { result: PublicRefresh }) {
  const { totals } = result;
  return <section className="panel standalone identity-panel" aria-labelledby="wallet-refresh-title">
    <h2 id="wallet-refresh-title">Wallet refresh</h2>
    <dl>
      <dt>Latest verified-through block</dt><dd>{numbers.format(result.through)}</dd>
      <dt>Last successful refresh</dt><dd>{result.refreshedAt === null ?
        "Verified checkpoint imported" : <UtcTime time={Math.floor(result.refreshedAt / 1_000)} />}</dd>
      {result.from !== null && <>
        <dt>Refresh coverage</dt><dd>Blocks {numbers.format(result.from)}–{numbers.format(result.through)}</dd>
        <dt>Confirmed BUYs</dt><dd>{totals.buys}</dd>
        <dt>Confirmed SELLs</dt><dd>{totals.sells}</dd>
        <dt>Confirmed gross trading volume</dt><dd>{usdc(totals.volumeRaw)}</dd>
        <dt>Partial realized PnL before network fees</dt>
        <dd title={totals.realizedRaw === null ? undefined : `${totals.realizedRaw} USDC atomic units`}>{usdc(totals.realizedRaw)}</dd>
        <dt>Sales with verified FIFO basis</dt><dd>{totals.pricedSales} of {totals.sells}</dd>
      </>}
      <dt>Wallet-wide PnL</dt><dd>Incomplete history</dd>
      <dt>Unrealized PnL</dt><dd>Unavailable</dd>
    </dl>
    {result.from === null ? <p>Balances come from the imported verified checkpoint at the block above.</p> :
      <p>Forward refresh covers the range above using indexed wallet transfers, canonical receipts, and balance checks.
        Offsetting activity omitted by the index may go undetected.</p>}
    {result.from !== null && totals.buys + totals.sells > 0 && <>
      <h3>Recent verified forward trades</h3>
      {(result.recentTrades?.length ?? 0) < totals.buys + totals.sells &&
        <p>Transaction evidence is shown for {result.recentTrades?.length ?? 0} of {totals.buys + totals.sells} confirmed forward trades.</p>}
      {Boolean(result.recentTrades?.length) && <div className="table-scroll b20-snapshot-table" tabIndex={0} role="region" aria-label="Recent verified forward trades">
        <table><thead><tr><th scope="col">Side</th><th scope="col">Token</th><th scope="col">Settlement</th>
          <th scope="col">Realized PnL</th><th scope="col">Evidence</th></tr></thead>
          <tbody>{result.recentTrades?.map(trade => <tr key={trade.hash}><th scope="row">{trade.side}</th>
            <td><a className="text-link" title={trade.token} href={`https://basescan.org/token/${trade.token}`}>…{trade.token.slice(-6)}</a></td>
            <td>{usdc(trade.settledUsdcRaw)}</td>
            <td>{trade.side === "BUY" ? "Acquisition" : trade.realizedRaw === null ? "Unavailable · unknown FIFO basis" : usdc(trade.realizedRaw)}</td>
            <td><a className="text-link" href={`https://basescan.org/tx/${trade.hash}`}>Block {numbers.format(trade.block)}</a></td>
          </tr>)}</tbody>
        </table>
      </div>}
    </>}
    <h3>B20 balances at the verified block</h3>
    {result.positions.length === 0 ? <p>No open B20 positions.</p> :
      <div className="table-scroll b20-snapshot-table" tabIndex={0} role="region" aria-label="B20 balances and cost basis">
        <table>
          <thead><tr><th scope="col">Token</th><th scope="col">B20 balance</th><th scope="col">Known basis</th>
            <th scope="col">Units with basis (raw)</th><th scope="col">Units without basis (raw)</th></tr></thead>
          <tbody>{result.positions.map(position => <tr key={position.token}>
            <th scope="row"><a className="text-link" title={position.token} aria-label={`B20 token ${position.token}`}
              style={{ whiteSpace: "nowrap" }} href={`https://basescan.org/token/${position.token}`}>
              …{position.token.slice(-6)}
            </a></th>
            <td>{quantity(position.displayRaw, position.decimals)}</td>
            <td>{usdc(position.knownBasisRaw)}</td>
            <td>{numbers.format(BigInt(position.knownBasisQuantityRaw))}</td>
            <td>{numbers.format(BigInt(position.unknownBasisQuantityRaw))}</td>
          </tr>)}</tbody>
        </table>
      </div>}
  </section>;
}
