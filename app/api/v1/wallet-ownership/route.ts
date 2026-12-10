import { profileStore } from "@/lib/identity/profile-store";
import { verifyWalletOwnership } from "@/lib/identity/verify-wallet";
import { createWalletOwnershipHandler } from "@/lib/identity/wallet-ownership";

import { deployment, pilot } from "@/lib/storage/runtime";
import { requirePilotIngress } from "@/lib/storage/ingress";

export const runtime = "nodejs";
export const maxDuration = 15;
export const POST = requirePilotIngress(createWalletOwnershipHandler({
  store: profileStore, verify: verifyWalletOwnership, backend: pilot.store, publish: deployment.features.identityPublication,
}), "walletSigning");
