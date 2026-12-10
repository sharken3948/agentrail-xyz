"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { createCopyReads } from "@/lib/copy-trading/browser-reads";
import { baseChain, useCopyWallet } from "./copy-wallet";

const CopyReadsContext = createContext<ReturnType<typeof createCopyReads> | null>(null);

export function CopyReadsProvider({ children }: { children: ReactNode }) {
  const { sessionStatus, wallet } = useCopyWallet();
  const owner = sessionStatus === "authenticated" && wallet.chainId === baseChain ? wallet.account : null;
  const version = wallet.version;
  const reads = useMemo(() => owner ? createCopyReads(owner) : null, [owner, version]);
  return <CopyReadsContext.Provider value={reads}>{children}</CopyReadsContext.Provider>;
}

export function useCopyReads() {
  return useContext(CopyReadsContext);
}
