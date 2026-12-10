import { getAddress, type Address } from "viem";

// Coinbase-issued stock contracts in the official Base asset list.
// https://www.base.org/assets
export const b20Assets = [
  ["NVDAc", "0xb20000000000000000000078ee7ce2fE4908108C"],
  ["METAc", "0xb2000000000000000000008bC8786B856E61707C"],
  ["AAPLc", "0xb200000000000000000000C2e324d24d7eEcd1fb"],
  ["GOOGLc", "0xb2000000000000000000002D0BA3164cc74f58B7"],
  ["AMZNc", "0xb200000000000000000000d9192b6B456483C2E8"],
  ["MSFTc", "0xB200000000000000000000Ab99cFa739E253872B"],
  ["MSTRc", "0xb2000000000000000000004884b426556b92883d"],
  ["SNDKc", "0xb200000000000000000000397293Cb8cda9a10c5"],
  ["ANTc", "0xb20000000000000000000016e38fd364d271ba28"],
  ["MUc", "0xb200000000000000000000fd2f87532b90095211"],
  ["SPCXc", "0xb2000000000000000000007b9fcbd005511aCBd5"],
  ["TSLAc", "0xb2000000000000000000001e800a7f5189430cD0"],
].map(([symbol, address]) => ({ symbol, address: getAddress(address) }));

const assetsByAddress = new Map(b20Assets.map(asset => [asset.address.toLowerCase(), asset]));

export function findB20Asset(address: Address) {
  return assetsByAddress.get(address.toLowerCase());
}
