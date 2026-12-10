import catalog from "@/data/b20-contracts-8453.json";

// Exact copy of the contract catalog used by the verified checkpoints.
export const catalogSha256 = "6a52ed40bd977be6f0f2aff8732b9fdbadd1905e873519a26d8d17966b18d3f5";
const symbols = new Map(Object.entries(catalog));

export function catalogSymbol(token: string) {
  return symbols.get(token.toLowerCase());
}
