import { ShieldAlert } from "lucide-react";
import { betaLimits } from "@/lib/copy-trading/copy-guide";

// The beta limits, shown wherever a visitor chooses a trader or authorizes a grant.
export function BetaNotice() {
  return <aside className="beta-notice" aria-label="Beta limits">
    <strong><ShieldAlert size={16} aria-hidden /> Beta limits</strong>
    <ul>{betaLimits.map(item => <li key={item}>{item}</li>)}</ul>
  </aside>;
}
