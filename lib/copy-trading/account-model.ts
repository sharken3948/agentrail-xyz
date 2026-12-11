import { encodeAbiParameters, encodeFunctionData, isAddressEqual, keccak256, parseAbi, stringToHex, type Address, type Hash, type Hex } from "viem";
import { sameCallIgnoringAttribution, withBuilderSuffix } from "./builder-code";
import { settlement } from "@/lib/b20/venues";
import { copyExecutionFee, deployedCopyPolicy } from "@/lib/b20/copy-release";

export const accountChainId = 8453;
export const accountFactory = "0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842";
export const accountImplementation = "0x00000110dCdEdC9581cb5eCB8467282f2926534d";
export const accountNonce = BigInt(keccak256(stringToHex("agentrail:copy-trading:base:owner-only:v1")));
export const factoryAbi = parseAbi([
  "function implementation() view returns (address)",
  "function getAddress(bytes[] owners, uint256 nonce) view returns (address)",
  "function createAccount(bytes[] owners, uint256 nonce) payable returns (address)",
]);
export const accountAbi = parseAbi([
  "function ownerCount() view returns (uint256)",
  "function isOwnerAddress(address owner) view returns (bool)",
  "function ownerAtIndex(uint256 index) view returns (bytes)",
  "function execute(address target, uint256 value, bytes data) payable",
  "function removeOwnerAtIndex(uint256 index, bytes owner)",
]);
export const fundingAbi = parseAbi([
  "function transfer(address recipient, uint256 amount) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);
export const grantAbi = parseAbi([
  "function authorize(address executor,uint64 perOrderUSDC,uint64 totalUSDC,uint64 expiry)",
  "function revoke()",
  "function grants(address wallet) view returns(address executor,uint64 expiry,uint64 perOrderUSDC,uint64 totalUSDC,uint64 usedUSDC,uint64 version)",
  "event Authorized(address indexed wallet,address indexed executor,uint64 expiry,uint64 perOrderUSDC,uint64 totalUSDC)",
  "event Revoked(address indexed wallet)",
]);
export const walletBatchAbi = parseAbi([
  "function addOwnerAddress(address owner)",
  "function executeBatch((address target,uint256 value,bytes data)[] calls)",
]);
export const pilotPerOrder = BigInt(1_000_000);
export const pilotTurnover = BigInt(2_000_000);
// Upper bound accepted by grant checks, the signer and the copy path. The deployed policy enforces the same 7 days.
export const pilotDuration = BigInt(7 * 24 * 3600);
// Lifetimes an owner may choose when preparing a grant. All stay inside pilotDuration.
export const grantDurations = { "1h": 3_600, "6h": 21_600, "12h": 43_200, "24h": 86_400 } as const;
export type GrantDuration = keyof typeof grantDurations;
export const defaultGrantDuration: GrantDuration = "1h";
export const grantDurationLabels: Record<GrantDuration, string> = { "1h": "1 hour", "6h": "6 hours", "12h": "12 hours", "24h": "24 hours" };
export function parseGrantDuration(value: unknown): GrantDuration | null {
  if (value === undefined) return defaultGrantDuration;
  return typeof value === "string" && Object.hasOwn(grantDurations, value) ? value as GrantDuration : null;
}
// Orders the executor may submit under one grant version: a buy and a sell per full order, capped.
export function grantOrderLimit(perOrder: bigint, total: bigint) {
  if (perOrder <= BigInt(0) || total <= BigInt(0)) return 0;
  const orders = Number((total + perOrder - BigInt(1)) / perOrder) * 2;
  return Math.min(copyExecutionFee.maxOrders, orders);
}
export function grantExecutionFee(perOrder: bigint, total: bigint) {
  return copyExecutionFee.perOrderRaw * BigInt(grantOrderLimit(perOrder, total));
}
export type GrantTerms = { perOrderRaw: string; totalRaw: string; expiry: number; install: boolean; feeRaw?: string };

export type TradingAccount = { owner: Address; address: Address };
export type Funding = { hash: Hex; amountRaw: string; state: "pending" | "confirmed" | "reverted" };
export type AccountSnapshot = {
  primaryUsdcRaw: string;
  balanceRaw: string;
  allocatedRaw: string;
  availableRaw: string;
  block: string;
  state: "setup-required" | "owner-only" | "additional-owners" | "ownership-unverified";
};
export type TradingAccountView = {
  wallet: Address;
  account: TradingAccount | null;
  snapshot: AccountSnapshot | null;
  funding: Funding | null;
  nvdaBalanceRaw?: string;
  walletFunding?: boolean;
  copyGrantEnabled?: boolean;
  grant?: { state: "missing" | "confirmed" | "revoked" | "expired" | "spent" | "unavailable"; installed: boolean; terms?: GrantTerms; executor?: Address; usedRaw?: string };
  receipts?: OwnerReceipt[];
};
export type AccountAction = "setup" | "fund" | "withdraw" | "withdraw-nvdac" | "revoke" | "grant" | "revoke-grant";
export type OwnerReceipt = { action: AccountAction; hash: Hex; state: "pending" | "confirmed" | "failed" | "revoked" };
export const nvdaDecimals = 8;
export function parseNvdaWithdrawal(input: unknown) {
  return typeof input === "string" && /^[1-9]\d{0,77}$/.test(input) ? BigInt(input) : null;
}
export type UnsignedAccountRequest = {
  action: AccountAction;
  chainId: typeof accountChainId;
  from: Address;
  to: Address;
  account: Address;
  data: Hex;
  value: "0x0";
  amountRaw: string | null;
  revokedIndex?: string;
  revokedOwner?: Hex;
  grant?: GrantTerms;
};
export function ownerRequestId(request: UnsignedAccountRequest): Hash {
  return keccak256(encodeAbiParameters([{ type: "string" }, { type: "address" }, { type: "address" }, { type: "bytes" }],
    [request.action, request.from, request.to, request.data]));
}
export function matchesOwnerRequest(expected: UnsignedAccountRequest, actual: UnsignedAccountRequest) {
  return expected.action === actual.action && expected.chainId === actual.chainId &&
    isAddressEqual(expected.from, actual.from) && isAddressEqual(expected.to, actual.to) &&
    isAddressEqual(expected.account, actual.account) && sameCallIgnoringAttribution(expected.data, actual.data) && expected.value === actual.value &&
    expected.amountRaw === actual.amountRaw && expected.revokedIndex === actual.revokedIndex && expected.revokedOwner === actual.revokedOwner;
}
export const accountOwnerBytes = (owner: Address) => encodeAbiParameters([{ type: "address" }], [owner]);
export const accountFactoryArgs = (owner: Address) => [[accountOwnerBytes(owner)], accountNonce] as const;

export function policyWalletCall(account: TradingAccount, policy: Address,
  grant?: { executor: Address; perOrder: bigint; total: bigint; expiry: bigint; install?: boolean; fee?: bigint }) {
  const value = BigInt(0);
  const authorization = grant ? encodeFunctionData({ abi: grantAbi, functionName: "authorize",
    args: [grant.executor, grant.perOrder, grant.total, grant.expiry] }) : encodeFunctionData({ abi: grantAbi, functionName: "revoke" });
  const install = grant && grant.install !== false;
  // The prepaid execution fee moves in the same owner-signed batch, so a grant cannot exist without it.
  const fee = grant?.fee !== undefined && grant.fee > BigInt(0) ? [{ target: settlement.address as Address, value,
    data: encodeFunctionData({ abi: fundingAbi, functionName: "transfer", args: [copyExecutionFee.recipient, grant.fee] }) }] : [];
  return install || fee.length ? encodeFunctionData({ abi: walletBatchAbi, functionName: "executeBatch", args: [[
    ...install ? [{ target: account.address, value, data: encodeFunctionData({ abi: walletBatchAbi, functionName: "addOwnerAddress", args: [policy] }) }] : [],
    { target: policy, value, data: authorization },
    ...fee,
  ]] }) : encodeFunctionData({ abi: accountAbi, functionName: "execute", args: [policy, value, authorization] });
}

export function buildPolicyRequest(account: TradingAccount, terms?: GrantTerms): UnsignedAccountRequest {
  const grant = terms && { executor: deployedCopyPolicy.executor, perOrder: BigInt(terms.perOrderRaw), total: BigInt(terms.totalRaw),
    expiry: BigInt(terms.expiry), install: terms.install, ...(terms.feeRaw !== undefined && { fee: BigInt(terms.feeRaw) }) };
  return { action: terms ? "grant" : "revoke-grant", chainId: accountChainId, from: account.owner, to: account.address,
    account: account.address, amountRaw: null, value: "0x0", data: withBuilderSuffix(policyWalletCall(account, deployedCopyPolicy.address, grant)),
    ...(terms && { grant: terms }) };
}

export function withdrawalCalldata(owner: Address, token: Address, amount: bigint) {
  return encodeFunctionData({ abi: accountAbi, functionName: "execute", args: [
    token, BigInt(0), encodeFunctionData({ abi: fundingAbi, functionName: "transfer", args: [owner, amount] }),
  ] });
}

export function buildAccountRequest(account: TradingAccount, action: "setup"): UnsignedAccountRequest;
export function buildAccountRequest(account: TradingAccount, action: "fund" | "withdraw" | "withdraw-nvdac", amount: bigint): UnsignedAccountRequest;
export function buildAccountRequest(account: TradingAccount, action: "revoke", index: bigint, removed: Hex): UnsignedAccountRequest;
export function buildAccountRequest(account: TradingAccount, action: Exclude<AccountAction, "grant" | "revoke-grant">, value?: bigint, removed?: Hex): UnsignedAccountRequest {
  const request = unsuffixedAccountRequest(account, action, value, removed);
  return { ...request, data: withBuilderSuffix(request.data) };
}

function unsuffixedAccountRequest({ owner, address }: TradingAccount, action: Exclude<AccountAction, "grant" | "revoke-grant">, value?: bigint, removed?: Hex): UnsignedAccountRequest {
  const amount = action === "fund" || action === "withdraw" || action === "withdraw-nvdac" ? value! : null;
  const base = { action, chainId: accountChainId, from: owner, account: address, value: "0x0", amountRaw: amount?.toString() ?? null } as const;
  switch (action) {
    case "setup": return { ...base, to: accountFactory, data: encodeFunctionData({ abi: factoryAbi, functionName: "createAccount", args: accountFactoryArgs(owner) }) };
    case "fund": return { ...base, to: settlement.address, data: encodeFunctionData({ abi: fundingAbi, functionName: "transfer", args: [address, amount!] }) };
    case "withdraw": return { ...base, to: address, data: withdrawalCalldata(owner, settlement.address, amount!) };
    case "withdraw-nvdac": return { ...base, to: address, data: withdrawalCalldata(owner, deployedCopyPolicy.token.address, amount!) };
    case "revoke": return { ...base, to: address, revokedIndex: String(value), revokedOwner: removed,
      data: encodeFunctionData({ abi: accountAbi, functionName: "removeOwnerAtIndex", args: [value!, removed!] }) };
  }
}

// The export uses only public contract arguments. A copy can be used with a Base RPC and
// the primary wallet when Agentrail is unavailable.
export function accountRecovery({ owner, address }: TradingAccount) {
  return [
    "Agentrail • Coinbase Smart Wallet recovery on Base Mainnet (8453)",
    "Primary wallet: " + owner,
    "Trading account: " + address,
    "Coinbase factory: " + accountFactory,
    "Native Base USDC: " + settlement.address,
    "Factory nonce: " + accountNonce,
    "Open the same primary wallet on Base. It must still be an owner and have Base ETH for fees.",
    "Check the trading account on BaseScan or with your own Base RPC before preparing a transaction.",
    "If undeployed, the original factory request below prepares creation with the primary wallet as sole owner.",
    `cast call ${accountFactory} 'getAddress(bytes[],uint256)(address)' '[${accountOwnerBytes(owner)}]' ${accountNonce} --rpc-url "$BASE_RPC_URL"`,
    "Factory calldata: " + buildAccountRequest({ owner, address }, "setup").data,
    "",
    "Use cast call with the Base RPC of your choice (no signing needed):",
    'cast chain-id --rpc-url "$BASE_RPC_URL" # must return 8453',
    `cast call ${address} 'isOwnerAddress(address)(bool)' ${owner} --rpc-url "$BASE_RPC_URL"`,
    `cast call ${settlement.address} 'balanceOf(address)(uint256)' ${address} --rpc-url "$BASE_RPC_URL"`,
    "",
    "For withdrawal, set AMOUNT_RAW to the desired USDC amount in millionths. Generate unsigned calldata:",
    `TOKEN_CALL=$(cast calldata 'transfer(address,uint256)' ${owner} "$AMOUNT_RAW")`,
    'cast calldata \'execute(address,uint256,bytes)\' ' + settlement.address + ' 0 "$TOKEN_CALL"',
    "The primary wallet reviews a Base transaction to the trading account with that calldata and zero ETH value.",
    "For a B20 holding, use the verified token contract instead of USDC. Read its balanceOf and decimals on Base.",
    "Set AMOUNT_RAW in that token’s raw units. Keep the same primary-wallet recipient and trading-account destination.",
    "",
    "If you previously added an owner, verify its index and exact bytes. Keep the primary wallet registered.",
    "For the NVDAc copy grant, send a zero-value Base transaction to the trading account with this revoke calldata:",
    buildPolicyRequest({ owner, address }).data,
    `cast call ${address} 'ownerAtIndex(uint256)(bytes)' "$OWNER_INDEX" --rpc-url "$BASE_RPC_URL"`,
    'cast calldata \'removeOwnerAtIndex(uint256,bytes)\' "$OWNER_INDEX" "$OWNER_BYTES"',
    "Owner removal uses the same trading account as destination. Coinbase Spend Permissions require separate revocation.",
    "This export prepares no signatures and makes no requests to Agentrail.",
  ].join("\n");
}
