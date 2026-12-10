import "server-only";
import { createBaseRpc } from "../base/rpc";
import { queryIdentity } from "./registry";

export function lookupBaseIdentity(input: unknown) {
  return queryIdentity(input, createBaseRpc(AbortSignal.timeout(8_000)));
}
