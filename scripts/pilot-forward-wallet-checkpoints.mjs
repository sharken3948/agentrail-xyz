import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  decodeFunctionResult, encodeFunctionData, keccak256, parseAbi, toEventSelector,
} from 'viem';

const root = new URL('../', import.meta.url);
const data = new URL('.agentrail/data/', root);
const out = new URL('wallet-refresh-phase2/', data);
const journal = new URL('rpc-evidence.jsonl', out);
const phase1 = new URL('wallet-refresh-phase1/', data);
const read = path => readFileSync(path, 'utf8');
const rows = path => read(path).trim().split('\n').filter(Boolean).map(JSON.parse);
const sha = contents => createHash('sha256').update(contents).digest('hex');
const hex = n => '0x' + BigInt(n).toString(16);
const word = n => '0x' + BigInt(n).toString(16).padStart(64, '0');
const lower = a => a?.toLowerCase();
const zero = '0x' + '0'.repeat(40);
const registry = '0x8004a169fb4a3325136eb29fa0ceb6d2e539a432';
const multicall = '0xca11bde05977b3631167028862be2a173976ca11';
const implementationSlot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const walletKey = '0x2ac6109326e720d1435c0db66f7e35eda7839f52b6f1f5520a60788e132b4e39';
const transferTopic = toEventSelector('Transfer(address,address,uint256)');
const metadataTopic = toEventSelector('MetadataSet(uint256,string,string,bytes)');
const upgradedTopic = toEventSelector('Upgraded(address)');
const swapTopic = toEventSelector('Swap(address,address,int256,int256,uint160,uint128,int24)');
const uniswap = '0x33128a8fc17869897dce68ed026d694621f6fdfd';
const uniFactoryAbi = parseAbi(['function getPool(address tokenA,address tokenB,uint24 fee) view returns (address)']);
const slipstreamFactories = new Set([
  '0x5e7bb104d84c7cb9b682aac2f3d509f5f406809a',
  '0xade65c38cd4849adba595a4323a8c7ddfe89716a',
  '0xf8f2eb4940cfe7d13603dddd87f123820fc061ef',
  '0x9cb220581b91b0c83223012fe69688b92ad07a76',
]);
const abi = parseAbi([
  'function getAgentWallet(uint256) view returns (address)',
  'function ownerOf(uint256) view returns (address)',
  'function supportsInterface(bytes4) view returns (bool)',
  'function balanceOf(address) view returns (uint256)',
  'function multiplier() view returns (uint256)',
  'function factory() view returns (address)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function tickSpacing() view returns (int24)',
  'function fee() view returns (uint24)',
  'function getPool(address tokenA,address tokenB,int24 tickSpacing) view returns (address)',
  'function decimals() view returns (uint8)',
  'function getBlockNumber() view returns (uint256)',
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])',
]);
const methodsCU = {
  eth_chainId: 0, eth_getBlockByNumber: 20, eth_getCode: 20, eth_getStorageAt: 20,
  eth_call: 26, eth_getLogs: 60, alchemy_getAssetTransfers: 120,
  eth_getTransactionReceipt: 20, eth_getTransactionByHash: 20,
};
const requestCap = 90;
const selected = [
  ['Panda', '0x3e1fe6c4e81b9f59912b0b9074e71dd2f1a61919'],
  ['Multiple known IDs and archived known basis', '0xcd0b67a61e5e8f4616c19e421e929813b6d947df'],
  ['Low activity and archived unknown basis', '0x15aee2e2f572ab186bf196f2cf24006a555cdae6'],
];
const started = performance.now();
let key = process.env.ALCHEMY_API_KEY;
if (!key) {
  key = read(new URL('.env.local', root)).match(/^\s*(?:export\s+)?ALCHEMY_API_KEY\s*=\s*([^\r\n]+)$/m)?.[1]
    ?.trim().replace(/^(['"])(.*)\1$/, '$2');
}
if (!key || !/^[\w-]+$/.test(key)) throw new Error('Alchemy API key unavailable');
const endpoint = 'https://base-mainnet.g.alchemy.com/v2/' + key;

function requireEvidence(condition, message) {
  if (!condition) throw new Error(message);
}

function withRef(header) {
  return { blockHash: header.hash, requireCanonical: true };
}

function record(label, entry) {
  const line = JSON.stringify({ label, ...entry }).split(key).join('[redacted]');
  appendFileSync(journal, line + '\n', { mode: 0o600 });
}

async function rpc(label, method, params = []) {
  const existing = existsSync(journal) ? rows(journal) : [];
  const id = existing.filter(row => row.phase === 'attempt').length + 1;
  requireEvidence(id <= requestCap, 'RPC hard cap reached');
  record(label, { phase: 'attempt', id, method, params });
  const begin = performance.now();
  const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
  let status = null;
  let bytes = 0;
  let result;
  let error = null;
  try {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
      redirect: 'error', signal: AbortSignal.timeout(25_000),
    });
    status = response.status;
    const buffer = await response.arrayBuffer();
    bytes = buffer.byteLength;
    if (!response.ok) {
      let wire;
      try { wire = JSON.parse(Buffer.from(buffer)); } catch { /* Site error has no JSON body. */ }
      error = { code: 'HTTP_' + status, ...(wire?.error ? {
        rpcCode: wire.error.code, message: String(wire.error.message).slice(0, 500),
      } : {}) };
    } else {
      const wire = JSON.parse(Buffer.from(buffer));
      if (wire.error) error = { code: wire.error.code, message: String(wire.error.message).slice(0, 500) };
      else if (wire.id !== id || !Object.hasOwn(wire, 'result')) error = { code: 'INVALID_RPC_RESULT' };
      else result = wire.result;
    }
  } catch (failure) {
    error = { code: failure.cause?.code ?? failure.name ?? 'TRANSPORT_ERROR' };
  }
  record(label, { phase: 'result', id, status, responseBytes: bytes, requestBytes: Buffer.byteLength(body),
    elapsedMs: Math.round(performance.now() - begin), error, result });
  return { id, result, error };
}

async function checked(label, method, params = []) {
  const item = await rpc(label, method, params);
  if (item.error || item.result === null) throw new Error(label + ': ' + (item.error?.code ?? 'null'));
  return item;
}

async function header(label, at) {
  const { id, result } = await checked(label, 'eth_getBlockByNumber', [at, false]);
  requireEvidence(/^0x[0-9a-f]{64}$/.test(result.hash) && /^0x[0-9a-f]{64}$/.test(result.parentHash),
    'Malformed Base header');
  if (at !== 'finalized') requireEvidence(BigInt(result.number) === BigInt(at), 'Header number mismatch');
  return { block: Number(BigInt(result.number)), hash: result.hash, parentHash: result.parentHash,
    timestamp: new Date(Number(BigInt(result.timestamp)) * 1000).toISOString(), rpcId: id };
}

function txCall(target, functionName, args = []) {
  return { target, functionName, args };
}

async function aggregate(label, at, calls) {
  const pin = txCall(multicall, 'getBlockNumber');
  const all = [pin, ...calls];
  const call = all.map(({ target, functionName, args }) => ({
    target, allowFailure: true, callData: encodeFunctionData({ abi, functionName, args }),
  }));
  const data = encodeFunctionData({ abi, functionName: 'aggregate3', args: [call] });
  const { result, id } = await checked(label, 'eth_call', [{ to: multicall, data }, withRef(at)]);
  const decoded = decodeFunctionResult({ abi, functionName: 'aggregate3', data: result });
  requireEvidence(decoded.length === all.length && decoded[0].success
    && Number(decodeFunctionResult({ abi, functionName: pin.functionName, data: decoded[0].returnData })) === at.block,
  'Multicall returned wrong block or cardinality');
  return { rpcId: id, values: decoded.slice(1).map(({ success, returnData }, i) => {
    if (!success || returnData === '0x') return null;
    try {
      const value = decodeFunctionResult({ abi, functionName: calls[i].functionName, data: returnData });
      return typeof value === 'bigint' ? value.toString() : typeof value === 'string' ? lower(value) : value;
    } catch {
      return null;
    }
  }) };
}

function normalizedLog(log) {
  requireEvidence(!log.removed && log.topics.length === 3 && log.topics[0] === transferTopic
    && /^0x[0-9a-f]{64}$/.test(log.data), 'Malformed ERC-20 transfer log');
  return { block: Number(BigInt(log.blockNumber)), blockHash: log.blockHash, tx: log.transactionHash,
    transactionIndex: Number(BigInt(log.transactionIndex)), logIndex: Number(BigInt(log.logIndex)),
    token: lower(log.address), from: '0x' + log.topics[1].slice(-40), to: '0x' + log.topics[2].slice(-40),
    raw: BigInt(log.data).toString() };
}

function sortedTransfers(logs) {
  return [...logs.values()].sort((a, b) => a.block - b.block || a.transactionIndex - b.transactionIndex || a.logIndex - b.logIndex);
}

function logKey(log) {
  return [log.blockHash, log.tx, log.logIndex].join(':');
}

async function chainLogs(label, from, to, topics, address) {
  return rpc(label, 'eth_getLogs', [{ fromBlock: hex(from), toBlock: hex(to), topics, ...(address ? { address } : {}) }]);
}

async function registryLogs(label, from, to, ids) {
  const indexed = ids.map(word);
  const calls = [
    await chainLogs(label + ':walletMetadata', from, to, [metadataTopic, indexed, walletKey], registry),
    await chainLogs(label + ':nftTransfer', from, to, [transferTopic, null, null, indexed], registry),
    await chainLogs(label + ':upgraded', from, to, [upgradedTopic], registry),
  ];
  return { rpcIds: calls.map(x => x.id), complete: calls.every(x => Array.isArray(x.result) && !x.error),
    mutations: calls.slice(0, 2).flatMap(x => x.result ?? []),
    upgrades: calls.at(-1).result ?? [] };
}

async function indexedTransfers(wallet, from, to, catalog, request = rpc) {
  const sides = [];
  for (const direction of ['fromAddress', 'toAddress']) {
    const params = { fromBlock: hex(from), toBlock: hex(to), category: ['erc20'],
      excludeZeroValue: false, maxCount: '0x2', order: 'asc', [direction]: wallet };
    const seen = new Set();
    const all = new Map();
    const ids = [];
    let pageKey;
    let complete = false;
    let badPage = false;
    let priorBlock = from;
    for (let page = 0; page < 5; page++) {
      const item = await request('indexed:' + wallet + ':' + direction, 'alchemy_getAssetTransfers',
        [{ ...params, ...(pageKey ? { pageKey } : {}) }]);
      ids.push(item.id);
      if (!Array.isArray(item.result?.transfers)) break;
      for (const row of item.result.transfers) {
        const block = Number(BigInt(row.blockNum));
        if (block < priorBlock || block > to || lower(row[direction === 'fromAddress' ? 'from' : 'to']) !== wallet
            || row.category !== 'erc20' || typeof row.uniqueId !== 'string' || all.has(row.uniqueId)) {
          badPage = true;
          break;
        }
        priorBlock = block;
        all.set(row.uniqueId, { block, tx: row.hash, token: lower(row.rawContract?.address) });
      }
      if (badPage) break;
      pageKey = item.result.pageKey;
      if (!pageKey) { complete = true; break; }
      if (seen.has(pageKey)) break;
      seen.add(pageKey);
    }
    sides.push({ direction, rpcIds: ids, complete, externalERC20Rows: all.size,
      catalogRows: [...all.values()].filter(row => catalog.has(row.token)) });
  }
  return sides;
}

async function directTransfers(label, from, to, catalog) {
  const wallets = selected.map(([, wallet]) => '0x' + wallet.slice(2).padStart(64, '0'));
  const out = await chainLogs(label + ':out', from, to, [transferTopic, wallets]);
  const incoming = await chainLogs(label + ':in', from, to, [transferTopic, null, wallets]);
  const complete = [out, incoming].every(x => !x.error && Array.isArray(x.result));
  const evidence = new Map();
  if (complete) {
    for (const [index, batch] of [out, incoming].entries()) {
      for (const log of batch.result) {
        if (!catalog.has(lower(log.address))) continue;
        const row = normalizedLog(log);
        const address = index === 0 ? row.from : row.to;
        requireEvidence(row.block >= from && row.block <= to
          && wallets.includes('0x' + address.slice(2).padStart(64, '0')), 'Transfer query response outside requested bounds');
        const key = logKey(row);
        if (evidence.has(key)) requireEvidence(JSON.stringify(evidence.get(key)) === JSON.stringify(row), 'Conflicting transfer log');
        evidence.set(key, row);
      }
    }
  }
  return { complete, rpcIds: [out.id, incoming.id], records: sortedTransfers(evidence),
    rawRows: [out, incoming].map(x => x.result?.length ?? null) };
}

async function identityAt(label, at, ids) {
  const calls = [txCall(registry, 'supportsInterface', ['0x80ac58cd']),
    txCall(registry, 'supportsInterface', ['0x01ffc9a7']),
    ...ids.flatMap(id => [txCall(registry, 'ownerOf', [BigInt(id)]), txCall(registry, 'getAgentWallet', [BigInt(id)])])];
  const result = await aggregate(label, at, calls);
  return { rpcId: result.rpcId, erc721: result.values[0], erc165: result.values[1],
    bindings: Object.fromEntries(ids.map((id, i) => [id, { owner: result.values[2 + i * 2], agentWallet: result.values[3 + i * 2] }])) };
}

async function fingerprint(label, at) {
  const proxy = await checked(label + ':registry-code', 'eth_getCode', [registry, withRef(at)]);
  const slot = await checked(label + ':registry-implementation-slot', 'eth_getStorageAt',
    [registry, implementationSlot, withRef(at)]);
  const implementation = '0x' + slot.result.slice(-40);
  requireEvidence(implementation !== zero && proxy.result !== '0x', 'Registry code or implementation missing');
  const impl = await checked(label + ':implementation-code', 'eth_getCode', [implementation, withRef(at)]);
  const mc = await checked(label + ':multicall-code', 'eth_getCode', [multicall, withRef(at)]);
  requireEvidence(impl.result !== '0x' && mc.result !== '0x', 'Registry implementation or Multicall code missing');
  return { implementation, proxyCodeHash: keccak256(proxy.result), implementationCodeHash: keccak256(impl.result),
    multicallCodeHash: keccak256(mc.result), rpcIds: [proxy.id, slot.id, impl.id, mc.id] };
}

async function balances(label, at, wallet, catalog) {
  const tokens = [...catalog.keys()];
  const values = {};
  const rpcIds = [];
  for (let i = 0; i < tokens.length; i += 145) {
    const slice = tokens.slice(i, i + 145);
    const result = await aggregate(label, at, slice.map(token => txCall(token, 'balanceOf', [wallet])));
    rpcIds.push(result.rpcId);
    slice.forEach((token, index) => { values[token] = result.values[index]; });
  }
  return { rpcIds, values };
}

function compareIndex(direct, results, wallet) {
  return results.map(side => {
    const field = side.direction === 'fromAddress' ? 'from' : 'to';
    const directKeys = direct.filter(x => x[field] === wallet).map(x => [x.block, x.tx, x.token].join(':')).sort();
    const indexedKeys = side.catalogRows.map(x => [x.block, x.tx, x.token].join(':')).sort();
    return { ...side, rawLogParity: side.complete ? JSON.stringify(directKeys) === JSON.stringify(indexedKeys) : null };
  });
}

function usage() {
  const entries = rows(journal);
  const results = new Map(entries.filter(x => x.phase === 'result').map(x => [x.id, x]));
  const methods = {};
  const errors = [];
  let bytes = 0;
  let elapsedMs = 0;
  let completedMethodCU = 0;
  let attemptedMethodCU = 0;
  for (const call of entries.filter(x => x.phase === 'attempt')) {
    const result = results.get(call.id);
    methods[call.method] = (methods[call.method] ?? 0) + 1;
    attemptedMethodCU += methodsCU[call.method];
    if (result?.status === 200 && !result.error) completedMethodCU += methodsCU[call.method];
    bytes += result?.responseBytes ?? 0;
    elapsedMs += result?.elapsedMs ?? 0;
    if (!result || result.error) errors.push({ id: call.id, label: call.label, status: result?.status ?? null,
      error: result?.error ?? { code: 'NO_RESULT' } });
  }
  return { requests: results.size, attempts: entries.length - results.size, hardCap: requestCap, methods,
    attemptedMethodCU, completedMethodCU, billedCU: null, responseBytes: bytes,
    summedRequestMs: elapsedMs, currentProcessWallMs: Math.round(performance.now() - started), errors };
}

function artifact(name, value) {
  writeFileSync(new URL(name, out), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

const result = { historicalCompleteness: { established: false,
  registryDiscoveryThrough: 52731944, unknownAgentIds: 'unresolved',
  historicalTradeAndPnL: 'preserved Phase 1 scope; no correction' } };

async function main() {
  mkdirSync(out, { recursive: true, mode: 0o700 });
  requireEvidence(!existsSync(new URL('checkpoints.json', out)), 'Checkpoint output already exists');
  const catalogData = read(new URL('b20/contracts-8453.json', data));
  const catalog = new Map(Object.entries(JSON.parse(catalogData)));
  const manifest = JSON.parse(read(new URL('summary.json', phase1)));
  requireEvidence(sha(catalogData) === manifest.b20.catalog_sha256 && catalog.size === manifest.b20.contracts,
    'Pinned catalog mismatch');
  const baselineRows = rows(new URL('wallet_baselines.jsonl', phase1));
  const inventory = rows(new URL('fifo_inventory.jsonl', phase1));
  const profiles = selected.map(([label, wallet]) => {
    const row = baselineRows.find(x => x.wallet === wallet);
    requireEvidence(row?.agent_ids.length > 0, 'Selected wallet is missing from Phase 1');
    return { label, wallet, baseline: row, inventory: inventory.filter(x => x.wallet === wallet) };
  });
  const ids = [...new Set(profiles.flatMap(profile => profile.baseline.agent_ids))];
  result.versions = { catalogSha256: sha(catalogData), catalogContracts: catalog.size,
    phase1SummarySha256: sha(read(new URL('summary.json', phase1))),
    settlementClassifierSha256: sha(read(new URL('wallet_baseline_analysis.py', import.meta.url))),
    pilotScriptSha256: sha(read(new URL(import.meta.url))) };

  const chain = await checked('base-chain-id', 'eth_chainId');
  requireEvidence(BigInt(chain.result) === 8453n, 'Unexpected chain ID');
  const finalized = await header('finalized', 'finalized');
  result.finalized = finalized;
  const fromWide = finalized.block - 8_000 + 1;
  let from = fromWide;
  let registryScan = await registryLogs('registry-wide', from, finalized.block, ids);
  let scans = await directTransfers('direct-wide', from, finalized.block, catalog);
  result.wideProbe = { from, to: finalized.block, direct: scans, registry: registryScan };
  if (!registryScan.complete || !scans.complete) {
    from = finalized.block - 7;
    registryScan = await registryLogs('registry-short', from, finalized.block, ids);
    scans = await directTransfers('direct-short', from, finalized.block, catalog);
  }
  requireEvidence(registryScan.complete && scans.complete, 'Could not verify both directions and known-ID registry logs');
  const opening = await header('opening-header', hex(from - 1));
  result.simulation = { from, to: finalized.block, opening, direct: scans, registry: registryScan };
  const openIdentity = await identityAt('opening-identity', opening, ids);
  const closeIdentity = await identityAt('closing-identity', finalized, ids);
  const openContract = await fingerprint('opening', opening);
  const closeContract = await fingerprint('closing', finalized);
  const codeStable = ['implementation', 'proxyCodeHash', 'implementationCodeHash', 'multicallCodeHash']
    .every(key => openContract[key] === closeContract[key]) && registryScan.upgrades.length === 0;
  result.registry = { address: registry, openIdentity, closeIdentity, openContract, closeContract, codeStable,
    indexedEvents: { metadataTopic, walletKey, transferTopic, upgradedTopic, agentIds: ids } };

  result.wallets = [];
  for (const profile of profiles) {
    const { label, wallet, baseline } = profile;
    const indexed = await indexedTransfers(wallet, from, finalized.block, catalog);
    const outsideControl = from === fromWide ? null : await indexedTransfers(wallet, fromWide, finalized.block, catalog);
    const walletLogs = scans.records.filter(x => x.from === wallet || x.to === wallet);
    const start = await balances('opening-balances:' + wallet, opening, wallet, catalog);
    const end = await balances('closing-balances:' + wallet, finalized, wallet, catalog);
    const unknownTokens = [...catalog.keys()].filter(token => start.values[token] === null || end.values[token] === null);
    const deltas = new Map();
    for (const log of walletLogs) {
      deltas.set(log.token, (deltas.get(log.token) ?? 0n)
        + (log.to === wallet ? BigInt(log.raw) : 0n) - (log.from === wallet ? BigInt(log.raw) : 0n));
    }
    const mismatches = [...catalog.keys()].filter(token => !unknownTokens.includes(token)
      && BigInt(start.values[token]) + (deltas.get(token) ?? 0n) !== BigInt(end.values[token]));
    const relevant = [...catalog.keys()].filter(token => (start.values[token] !== '0' && start.values[token] !== null)
      || (end.values[token] !== '0' && end.values[token] !== null) || deltas.has(token)
      || profile.inventory.some(row => row.token === token));
    const meta = relevant.length ? await aggregate('token-metadata:' + wallet, finalized,
      relevant.flatMap(token => [txCall(token, 'decimals'), txCall(token, 'multiplier')])) : { rpcId: null, values: [] };
    const positions = relevant.map((token, i) => {
      const historical = profile.inventory.find(x => x.token === token);
      return { token, symbol: catalog.get(token), openingRaw: start.values[token], closingRaw: end.values[token],
        decimals: meta.values[2 * i], multiplierWad: meta.values[2 * i + 1],
        currentLots: end.values[token] === null ? null : end.values[token] === '0' ? []
          : [{ remainingRaw: end.values[token], basisUsdcRawExact: null, openingAnchorBlock: finalized.block }],
        historicalInventory: historical ? { through: historical.through_block, raw: historical.closing_balance_raw,
          lots: historical.lots, evidenceIds: historical.close_evidence_ids } : null,
      };
    });
    const binds = baseline.agent_ids.map(id => ({ id, atOpening: openIdentity.bindings[id],
      atCheckpoint: closeIdentity.bindings[id] }));
    const matches = binds.every(x => x.atCheckpoint.agentWallet === wallet && x.atCheckpoint.owner && x.atCheckpoint.owner !== zero);
    const reasons = [];
    if (!matches) reasons.push('KNOWN_AGENT_WALLET_MISMATCH_OR_UNAVAILABLE');
    if (!openIdentity.erc721 || !closeIdentity.erc721 || !codeStable) reasons.push('REGISTRY_IDENTITY_OR_UPGRADE_UNRESOLVED');
    if (unknownTokens.length) reasons.push('CATALOG_BALANCES_UNAVAILABLE');
    if (mismatches.length) reasons.push('INVENTORY_RECONCILIATION_FAILED');
    if (positions.some(x => x.decimals === null || x.multiplierWad === null || x.multiplierWad === '0')) {
      reasons.push('RELEVANT_TOKEN_METADATA_UNAVAILABLE');
    }
    result.wallets.push({ label, wallet, binds, reasons, checkpointCandidate: reasons.length === 0,
      scan: { catalogContracts: catalog.size, exactTransfers: walletLogs, indexed: compareIndex(scans.records, indexed, wallet),
        widerIndexedControl: outsideControl },
      inventory: { openBalanceRpcIds: start.rpcIds, closeBalanceRpcIds: end.rpcIds, metadataRpcId: meta.rpcId,
        opening: start.values, closing: end.values, unknownTokens, mismatches, positions },
      historicalPerformance: baseline.historical_performance });
  }
  const recheck = await header('closing-canonical-recheck', hex(finalized.block));
  const openingRecheck = await header('opening-canonical-recheck', hex(opening.block));
  result.anchorRecheck = { recheck, openingRecheck, matches: recheck.hash === finalized.hash && openingRecheck.hash === opening.hash };
  requireEvidence(result.anchorRecheck.matches, 'Canonical hash mismatch after simulation');
}

async function paginationFixture(wallet, token) {
  const from = 100;
  const to = 102;
  const row = (n, direction) => ({ blockNum: hex(n), uniqueId: 'fixture:' + n, hash: word(n), category: 'erc20',
    rawContract: { address: token }, [direction === 'fromAddress' ? 'from' : 'to']: wallet });
  const assertions = {};
  for (const scenario of ['normal', 'duplicate', 'repeatedCursor', 'interrupted']) {
    const seen = [];
    const scan = await indexedTransfers(wallet, from, to, new Set([token]), async (_label, _method, [params]) => {
      const direction = params.fromAddress ? 'fromAddress' : 'toAddress';
      seen.push({ direction, pageKey: params.pageKey ?? null, from: params.fromBlock, to: params.toBlock });
      if (direction === 'toAddress') return { id: seen.length, result: { transfers: [] } };
      const page = !params.pageKey ? { transfers: [row(100, direction), row(101, direction)], pageKey: 'next' }
        : scenario === 'normal' ? { transfers: [row(102, direction)] }
        : scenario === 'duplicate' ? { transfers: [row(101, direction)] }
        : scenario === 'repeatedCursor' ? { transfers: [], pageKey: 'next' }
        : null;
      return { id: seen.length, result: page };
    });
    assertions[scenario] = scan[0].complete === (scenario === 'normal') && scan[1].complete
      && seen.every(x => x.from === hex(from) && x.to === hex(to))
      && (scenario !== 'normal' || scan[0].catalogRows.length === 3 && seen[1].pageKey === 'next');
  }
  requireEvidence(Object.values(assertions).every(Boolean), 'Pagination fixture failed');
  return assertions;
}

async function runPositiveControl() {
  const phase2 = JSON.parse(read(new URL('checkpoints.json', out)));
  requireEvidence(phase2.anchorRecheck?.matches && !phase2.blocker, 'Complete the current checkpoint probe first');
  const wallet = selected[0][1];
  const archived = rows(new URL('classification_replay.jsonl', phase1))
    .find(row => row.wallet === wallet && row.block === 61639520 && row.expected.side === 'SELL');
  requireEvidence(archived && archived.parity, 'Archived Panda sale missing');
  const transferFixture = await paginationFixture(wallet, archived.asset);
  const { block, asset, tx: hash } = archived;
  const at = await header('panda-control:header', hex(block));
  const before = await header('panda-control:previous-header', hex(block - 1));
  requireEvidence(at.parentHash === before.hash, 'Historical header parent mismatch');
  const receipt = await checked('panda-control:receipt', 'eth_getTransactionReceipt', [hash]);
  const envelope = await checked('panda-control:tx', 'eth_getTransactionByHash', [hash]);
  requireEvidence(receipt.result.blockHash === at.hash, 'Historical receipt is outside its canonical block');
  const mutationScan = await registryLogs('panda-control:registry', block, block, [98568]);
  const open = await identityAt('panda-control:identity-before', before, [98568]);
  const end = await identityAt('panda-control:identity-end', at, [98568]);
  requireEvidence(mutationScan.complete && !mutationScan.mutations.length && !mutationScan.upgrades.length
    && open.bindings[98568].agentWallet === wallet && end.bindings[98568].agentWallet === wallet,
  'Panda binding at historical transaction position is unresolved');

  const pools = {};
  const poolProof = {};
  for (const log of receipt.result.logs.filter(x => x.topics[0] === swapTopic)) {
    const pool = lower(log.address);
    const proof = await aggregate('panda-control:pool-identity', at,
      ['factory', 'token0', 'token1', 'tickSpacing', 'fee'].map(functionName => txCall(pool, functionName)));
    const [factory, token0, token1, spacing, fee] = proof.values;
    requireEvidence(factory && token0 && token1 && (factory === uniswap || slipstreamFactories.has(factory)),
      'Unexpected Panda control factory');
    const isUniswap = factory === uniswap;
    const parameter = isUniswap ? fee : spacing;
    requireEvidence(parameter > 0, 'Missing Panda pool parameter');
    const data = encodeFunctionData({ abi: isUniswap ? uniFactoryAbi : abi, functionName: 'getPool',
      args: [token0, token1, parameter] });
    const mapping = await checked('panda-control:factory-getPool', 'eth_call', [{ to: factory, data }, withRef(at)]);
    requireEvidence('0x' + mapping.result.slice(-40) === pool, 'Factory did not attest Panda pool');
    pools[pool] = [token0, token1, at.hash];
    poolProof[pool] = { factory, token0, token1, parameter, rpcIds: [proof.rpcId, mapping.id] };
  }
  const indices = receipt.result.logs.filter(log => lower(log.address) === asset && log.topics[0] === transferTopic)
    .map(normalizedLog).filter(log => log.from === wallet || log.to === wallet).map(log => log.logIndex);
  const protocol = JSON.stringify({ wallet, asset, receipt: receipt.result, envelope: envelope.result, indices, pools });
  const child = spawnSync('python3', ['-c', `
import json, sys
from fractions import Fraction
from wallet_baseline_analysis import classify_settlement, acquire, consume
x = json.load(sys.stdin)
proof = classify_settlement(x["wallet"], x["asset"], x["receipt"], x["envelope"], set(x["indices"]), x["pools"])
lots = []
acquire(lots, "opening", 3, None)
acquire(lots, "new verified buy", 10, Fraction(17))
unknown_sale = consume(lots, 4)
known_sale = consume(lots, 5)
print(json.dumps({"proof": proof, "fifo_control": {"first_sale_unknown_raw": unknown_sale[1],
    "first_sale_pnl": None if unknown_sale[1] or unknown_sale[2] else "unexpected",
    "second_sale_unknown_raw": known_sale[1], "second_sale_unmatched_raw": known_sale[2],
    "second_sale_known_cost_raw_exact": str(known_sale[0]),
    "second_sale_pnl_at_12_micro_usdc_raw_exact": str(Fraction(12) - known_sale[0])}}))
`], { input: protocol, encoding: 'utf8', cwd: fileURLToPath(new URL('./', import.meta.url)),
    env: { ...process.env, ALCHEMY_API_KEY: '', PYTHONDONTWRITEBYTECODE: '1' } });
  requireEvidence(child.status === 0, 'Shared classifier control failed');
  const control = JSON.parse(child.stdout);
  const matches = Object.entries(archived.expected).every(([field, value]) => control.proof[field] === value);
  requireEvidence(matches && control.proof.same_block_pool_proof, 'Panda control did not reproduce the archived result');
  requireEvidence(control.fifo_control.first_sale_unknown_raw === 3 && control.fifo_control.first_sale_pnl === null
    && !control.fifo_control.second_sale_unknown_raw && !control.fifo_control.second_sale_unmatched_raw
    && control.fifo_control.second_sale_pnl_at_12_micro_usdc_raw_exact === '7/2', 'FIFO fixture failed');

  const capMessage = await chainLogs('provider-range-diagnostic', phase2.finalized.block - 10, phase2.finalized.block,
    [metadataTopic, [word(98568)], walletKey], registry);
  artifact('positive-control.json', { kind: 'one known archived Panda sale, excluded from recent and historical totals',
    header: at, previousHeader: before, receiptRpcId: receipt.id, envelopeRpcId: envelope.id, expected: archived.expected,
    binding: { id: 98568, before: open, after: end, mutationScan, citedPositions: indices },
    poolProof, paginationFixture: transferFixture, rangeProbe: { blocks: 11, rpcId: capMessage.id, error: capMessage.error },
    classifierSha256: phase2.versions.settlementClassifierSha256, matches, ...control });
  artifact('final-usage.json', usage());
  console.log(JSON.stringify({ pandaControl: control, rangeProbeError: capMessage.error, usage: usage() }, null, 2));
}

if (process.argv[2] === '--positive-control') {
  requireEvidence(!existsSync(new URL('positive-control.json', out)), 'Positive control already exists');
  await runPositiveControl();
} else {
  try {
    await main();
  } catch (error) {
    result.blocker = String(error.message).split(key).join('[redacted]');
    console.error(result.blocker);
  }
  if (existsSync(journal) && !existsSync(new URL('checkpoints.json', out))) {
    result.usage = usage();
    // A failed probe remains in the journal and counts against a subsequent run.
    if (result.finalized) artifact('checkpoints.json', result);
    console.log(JSON.stringify({ finalized: result.finalized, blocker: result.blocker,
      wallets: result.wallets?.map(w => ({ label: w.label, checkpointCandidate: w.checkpointCandidate,
        reasons: w.reasons, transfers: w.scan.exactTransfers.length, unknownTokens: w.inventory.unknownTokens.length })),
      usage: result.usage }, null, 2));
  }
  if (result.blocker) process.exitCode = 1;
}
