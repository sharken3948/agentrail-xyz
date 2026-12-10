import "server-only";

import data from "@/data/b20-wallet-performance.json";
import { createWalletSnapshot } from "./snapshot";

export const walletSnapshot = createWalletSnapshot(data);
