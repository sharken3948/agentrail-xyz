import type { TradingAccountView } from "./account-model";

type GrantState = NonNullable<TradingAccountView["grant"]>["state"];

export const expiredGrantNotice = "Grant expired. No trades can run.";
export const renewGrantLabel = "Renew grant";

// Which permission buttons the Wallet & Account page shows for the finalized grant state.
// An expired grant gets one prominent "Renew grant" (the normal grant flow) and no revoke button.
export function grantControls(state: GrantState | undefined, { owned, grantEnabled }: { owned: boolean; grantEnabled: boolean }) {
  const expired = state === "expired";
  return {
    expired,
    showGrant: owned && grantEnabled,
    grantLabel: expired ? renewGrantLabel : "Authorize NVDAc copying",
    grantPrimary: expired,
    showRevoke: owned && !expired,
    renewUnavailable: expired && !grantEnabled,
  };
}
