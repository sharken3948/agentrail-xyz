import { parseAbi } from "viem";

// Official Base deployments: https://github.com/aerodrome-finance/slipstream#deployments
export const dromos = {
  factory: "0x9CB220581b91b0C83223012FE69688b92aD07a76",
  router: "0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418",
} as const;

export const aerodromeSlipstream = [
  { factory: "0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A", router: "0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5" },
  { factory: "0xaDe65c38CD4849aDBA595a4323a8C7DdfE89716a", router: "0xcbBb8035cAc7D4B3Ca7aBb74cF7BdF900215Ce0D" },
  { factory: "0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef", router: "0x698Cb2b6dd822994581fEa6eA4Fc755d1363A92F" },
] as const;
export const slipstream = [...aerodromeSlipstream, dromos] as const;

export const settlement = { symbol: "USDC", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6 } as const;

export const factoryAbi = parseAbi(["function getPool(address tokenA, address tokenB, int24 tickSpacing) view returns (address pool)"]);
export const routerAbi = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, int24 tickSpacing, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
  "function exactOutputSingle((address tokenIn, address tokenOut, int24 tickSpacing, address recipient, uint256 deadline, uint256 amountOut, uint256 amountInMaximum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountIn)",
]);
export const swapAbi = parseAbi(["event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)"]);

export const entryPoints = [
  "0x5ff137d4b0fdcd49dca30c7cf57e578a026d2789",
  "0x0000000071727de22e5e9d8baf0edac6f37da032",
  "0x4337084d9e255ff0702461cf8895ce9e3b5ff108",
] as const;

export const entryPointAbi = parseAbi([
  "event BeforeExecution()",
  "event UserOperationEvent(bytes32 indexed userOpHash,address indexed sender,address indexed paymaster,uint256 nonce,bool success,uint256 actualGasCost,uint256 actualGasUsed)",
]);

export const poolIdentityAbi = parseAbi([
  "function factory() view returns(address)",
  "function tickSpacing() view returns(int24)",
]);

export function poolVenue(factory: string) {
  return factory.toLowerCase() === dromos.factory.toLowerCase() ? "Dromos Slipstream" : "Aerodrome Slipstream";
}
