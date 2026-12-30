import { ethers, EventFragment, EventLog, id, Interface } from "ethers";
import { getLogs as getLogsV1 } from ".";
import { Address } from "../types";
import { getBlockNumber } from "./blocks";
import { readCache, writeCache } from "./cache";
import { DEBUG_LEVEL2, debugLog } from "./debugLog";
import {
  getLogs as getIndexerLogs,
  IndexerGetLogsOptions,
  isIndexerEnabled,
} from "./indexer";
import runInPromisePool from "./promisePool";
import { ENV_CONSTANTS } from "./env";
import { getHash, tronToEvmAddress } from "./common";
import { enrichEthersArgsWithNamedProperties, padTopic32 } from "./logs.decode.shared";
import { getErrorEntries, getErrorText, isNotAboutRange, isRangeTooWideError } from "./logs.range";
import { RATE_LIMIT_PATTERN } from "./rpcErrors";

const currentVersion = "v3";

const BLOCK_BUFFER = 10;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const RPC_MULTI_TARGET_CHUNK = 25;
const MULTI_TARGET_FALLBACK_RE = /invalid|array|address|param|unmarshal|expected string|decode|\b400\b|bad request|not supported|limit|exceed|too many|large|result|timeout/i;

// one rpc rejecting the address list or the size of the answer is enough, but when every rpc is down, rate limited or
// refusing the key, asking again for each target only multiplies the failing requests
function shouldFallbackMultiTargetToSingle(e: any): boolean {
  if (isRangeTooWideError(e)) return true;
  return getErrorEntries(e).some((entry) => {
    const text = getErrorText(entry);
    return !isNotAboutRange(text) && !RATE_LIMIT_PATTERN.test(text) && MULTI_TARGET_FALLBACK_RE.test(text);
  });
}

function assertValidLogTarget(address: any, chain: string) {
  if (chain === "tron") return;
  if (typeof address !== "string" || !EVM_ADDRESS_RE.test(address)) {
    throw new Error(`Invalid EVM target address for getLogs on ${chain}: ${JSON.stringify(address)}`);
  }
}

// Deterministic client-side request errors (bad address/topic/params) will fail on RPCs too;
// skip RPC fallback so a broken adapter does not amplify into thousands of RPC getLogs retries.
function isDeterministicIndexerClientError(e: any): boolean {
  const status = e?.response?.status ?? e?.status;
  if (status === 400 || status === 422) return true;
  const msg = String(e?.message ?? e?._underlyingError ?? "");
  return /invalid evm target address|invalid address|invalid topic/i.test(msg);
}

// widen the fetched range forward by BLOCK_BUFFER, without asking for blocks the chain does not
// have yet and without ever returning less than the caller asked for
export function getBufferedToBlock(toBlock: number, head?: number, buffer = BLOCK_BUFFER): number {
  const buffered = toBlock + buffer;
  if (head === undefined) return buffered;
  return Math.min(buffered, Math.max(toBlock, head));
}

export function getCacheBuffer(requestedSpan: number, maxBlockRange?: number, buffer = BLOCK_BUFFER): number {
  if (!maxBlockRange) return buffer;
  return Math.max(0, Math.min(buffer, Math.floor((maxBlockRange - requestedSpan) / 2)));
}

/* -------------------------------------------------------------------------- */
/*                                   Types                                    */
/* -------------------------------------------------------------------------- */
export type GetLogsTopics = (string | string[] | null)[];

export type GetLogsOptions = {
  target?: Address;
  topic?: string;
  keys?: string[];
  fromBlock?: number;
  toBlock?: number;
  topics?: GetLogsTopics;
  extraTopics?: string[];
  chain?: string;
  eventAbi?: string | any;
  fromTimestamp?: number;
  toTimestamp?: number;
  skipCache?: boolean;
  skipCacheRead?: boolean;
  entireLog?: boolean;
  cacheInCloud?: boolean;
  onlyArgs?: boolean;
  targets?: Address[];
  flatten?: boolean;
  skipIndexer?: boolean;
  onlyIndexer?: boolean;
  debugMode?: boolean;
  noTarget?: boolean;
  parseLog?: boolean;
  processor?: (logs: any[]) => Promise<void> | void;
  maxBlockRange?: number;
  allowParseFailure?: boolean;
};

/* -------------------------------------------------------------------------- */
/*                                   getLogs                                  */
/* -------------------------------------------------------------------------- */

export async function getLogs(
  options: GetLogsOptions
): Promise<EventLog[] | EventLog[][] | any[]> {
  let {
    target,
    skipCache = false,
    skipCacheRead = false,
    cacheInCloud = false,
    keys = [],
    targets,
    flatten = true,
    skipIndexer = false,
    onlyIndexer = false,
    debugMode = false,
    processor,
    maxBlockRange,
  } = options;

  const { fromBlock, toBlock, topics, topic, transformLog, chain } =
    await getLogParams(options, false);

  /* ----------------------------- Indexer path ----------------------------- */

  // If the caller demands indexer only but it is disabled, fail fast
  if (onlyIndexer && !isIndexerEnabled(chain))
    throw new Error("onlyIndexer is true, but indexer is not enabled");

  if (fromBlock > toBlock) return targets?.length && !flatten ? targets.map(() => []) : [];

  const indexerFillsCache = cacheInCloud && !skipIndexer && isIndexerEnabled(chain);

  if (!skipIndexer && isIndexerEnabled(chain) && !indexerFillsCache) {
    try {
      const response = await getIndexerLogs({
        ...options,
        all: true, // internal service – always fetch full set
      });
      return response;
    } catch (e) {
      debugLog("Error in indexer getLogs", (e as Error).message);
      // If caller insisted on indexer only, or the query itself is malformed (400/422), propagate immediately
      if (onlyIndexer || isDeterministicIndexerClientError(e)) throw e;
      // Otherwise continue with RPC fallback
    }
  }

  if (!debugMode) debugMode = DEBUG_LEVEL2 && !!ENV_CONSTANTS.GET_LOGS_DEBUG;

  /* ------------------------ Multi-target parallel ------------------------- */

  if (targets?.length) {
    const baseOpts = { ...options, fromBlock, toBlock, skipIndexer: !indexerFillsCache, flatten: true };
    delete baseOpts.targets;

    // On pure RPC paths (non-indexed / skipIndexer, non-cloud-cache, non-Tron, no explicit maxBlockRange,
    // and full log objects so .address is present for per-target bucketing), batch targets into address arrays.
    if (!indexerFillsCache && !cacheInCloud && !maxBlockRange && !keys.length && chain !== "tron" && targets.length > 1) {
      const ordered: any[][] = new Array(targets.length);
      const uniqueLowerToIndices = new Map<string, number[]>();
      const uniqueTargets: Address[] = [];
      for (let i = 0; i < targets.length; i++) {
        const lower = targets[i].toLowerCase();
        const existing = uniqueLowerToIndices.get(lower);
        if (existing) {
          existing.push(i);
        } else {
          uniqueLowerToIndices.set(lower, [i]);
          uniqueTargets.push(targets[i]);
        }
      }

      const fallbackTargets: Address[] = [];
      const batchTargets: Address[] = [];

      if (skipCache) {
        batchTargets.push(...uniqueTargets);
      } else if (skipCacheRead) {
        // skipCacheRead with skipCache=false must merge into existing per-target cache files,
        // never overwrite them with only the new range.
        fallbackTargets.push(...uniqueTargets);
      } else {
        // Serve full local cache hits directly, route partial caches through single-target gap-fill,
        // and batch all completely uncached targets into multi-address eth_getLogs requests.
        await runInPromisePool({
          items: uniqueTargets,
          concurrency: 20,
          processor: async (address: Address) => {
            const cacheKey = getCacheKeyForTarget(chain, address, topics, keys);
            const raw = await readCache(cacheKey, { skipR2Cache: true, skipCompression: true });
            const existingCaches: logCache[] = raw?.caches?.length && raw.version === currentVersion ? raw.caches : [];
            if (!existingCaches.length) {
              batchTargets.push(address);
              return;
            }
            const covering = existingCaches.find(
              (c) => c.metadata.fromBlock <= fromBlock! && c.metadata.toBlock >= toBlock!
            );
            if (covering) {
              const filtered: any[] = [];
              for (let j = 0; j < covering.logs.length; j++) {
                const item = covering.logs[j];
                if (item.blockNumber >= fromBlock! && item.blockNumber <= toBlock!) {
                  filtered.push(transformLog(item));
                }
              }
              if (processor && filtered.length) await processor(filtered);
              for (const idx of uniqueLowerToIndices.get(address.toLowerCase()) ?? []) ordered[idx] = filtered;
            } else {
              fallbackTargets.push(address);
            }
          },
        });
      }

      if (batchTargets.length === 1) {
        fallbackTargets.push(batchTargets[0]);
        batchTargets.length = 0;
      }

      if (batchTargets.length > 1) {
        const chunks: Address[][] = [];
        for (let i = 0; i < batchTargets.length; i += RPC_MULTI_TARGET_CHUNK) {
          chunks.push(batchTargets.slice(i, i + RPC_MULTI_TARGET_CHUNK));
        }
        const buffer = getCacheBuffer(toBlock! - fromBlock! + 1, maxBlockRange);
        const fetchFrom = Math.max(fromBlock! - buffer, 0);
        let head: number | undefined;
        try { head = await getBlockNumber(chain); } catch (e) { }
        const fetchTo = getBufferedToBlock(toBlock!, head, buffer);

        await runInPromisePool({
          items: chunks,
          concurrency: 5,
          processor: async (chunk: Address[]) => {
            let chunkLogs: EventLog[];
            try {
              const res = await getLogsV1({
                chain,
                target: chunk,
                topic: topic as string,
                keys,
                topics,
                fromBlock: fetchFrom,
                toBlock: fetchTo,
              });
              chunkLogs = res.output;
            } catch (e) {
              if (shouldFallbackMultiTargetToSingle(e)) {
                fallbackTargets.push(...chunk);
                return;
              }
              throw e;
            }

            const byAddr = new Map<string, EventLog[]>();
            for (const addr of chunk) byAddr.set(addr.toLowerCase(), []);
            for (let i = 0; i < chunkLogs.length; i++) {
              const item = chunkLogs[i];
              const bucket = byAddr.get(String((item as any).address ?? "").toLowerCase());
              if (bucket) bucket.push(item);
            }

            for (const addr of chunk) {
              const lower = addr.toLowerCase();
              const rawLogs = byAddr.get(lower) ?? [];
              if (!skipCache) {
                const cacheKey = getCacheKeyForTarget(chain, addr, topics, keys);
                await writeCache(
                  cacheKey,
                  { caches: limitCacheSize([{ logs: rawLogs, metadata: { fromBlock: fetchFrom, toBlock: fetchTo } }], `target=${addr} topic=${topic}`), version: currentVersion },
                  { skipR2CacheWrite: true, skipCompression: true }
                );
              }
              const filtered: any[] = [];
              for (let j = 0; j < rawLogs.length; j++) {
                const item = rawLogs[j];
                if (item.blockNumber >= fromBlock! && item.blockNumber <= toBlock!) {
                  filtered.push(transformLog(item));
                }
              }
              if (processor && filtered.length) await processor(filtered);
              for (const idx of uniqueLowerToIndices.get(lower) ?? []) ordered[idx] = filtered;
            }
          },
        });
      }

      if (fallbackTargets.length) {
        await runInPromisePool({
          items: fallbackTargets,
          concurrency: 5,
          processor: async (address: Address) => {
            const logs = await getLogs({ ...baseOpts, target: address });
            for (const idx of uniqueLowerToIndices.get(address.toLowerCase()) ?? []) ordered[idx] = logs;
          },
        });
      }

      return flatten ? ordered.flat() : ordered;
    }

    const jobs = targets.map((address, idx) => ({ idx, address }));

    const proc = async (job: { idx: number; address: Address }) => {
      const logs = await getLogs({ ...baseOpts, target: job.address });
      return { idx: job.idx, logs };
    };

    const results = await runInPromisePool({ items: jobs, concurrency: 5, processor: proc });

    const ordered: any[][] = new Array(targets.length);
    for (const { idx, logs } of results) ordered[idx] = logs;

    return flatten ? ordered.flat() : ordered;
  }

  /* ----------------------- Split by maxBlockRange ------------------------- */

  const blockCount = toBlock - fromBlock + 1;
  // When caching to cloud for a single target, keep the whole range intact so _getCache() runs once
  // and only uncached gaps are split by maxBlockRange inside fetchLogs().
  if (maxBlockRange && blockCount > maxBlockRange && (!cacheInCloud || skipCache)) {
    const results: any[][] = [];
    for (
      let currentFromBlock = fromBlock;
      currentFromBlock <= toBlock;
      currentFromBlock += maxBlockRange
    ) {
      const currentToBlock = Math.min(
        currentFromBlock + maxBlockRange - 1,
        toBlock
      );
      const chunk = await getLogs({
        ...options,
        fromBlock: currentFromBlock,
        toBlock: currentToBlock,
      });
      results.push(chunk);
    }
    return flatten ? results.flat() : results;
  }

  /* ----------------------------- RPC fallback ----------------------------- */

  if (chain === "tron") target = tronToEvmAddress(target!);

  let caches = (await _getCache()) as logCache[];
  const firstRun = !caches.length;

  if (firstRun || skipCacheRead) {
    await addLogsToCache(fromBlock!, toBlock!);
  } else {
    // try to fill gaps compared to what is already cached
    let _from = fromBlock;
    let _to = toBlock;
    const firstCache = caches[0];
    const lastCache = caches[caches.length - 1];

    if (_to < firstCache.metadata.fromBlock || _from > lastCache.metadata.toBlock) {
      await addLogsToCache(_from, _to);
    } else {
      for (const c of caches) {
        const { fromBlock: cStart, toBlock: cEnd } = c.metadata;

        if (_from >= cEnd) continue;
        if (_from <= cStart) {
          await addLogsToCache(_from, Math.min(_to, cStart - 1));
        }
        if (_to <= cEnd) {
          _from = cEnd;
          break;
        }
        _from = cEnd;
      }
      if (_from < _to) await addLogsToCache(_from, _to);
    }
  }

  /* ---------------------------- Return result ----------------------------- */

  const out: any[] = [];
  for (const c of caches) {
    const { fromBlock: cStart, toBlock: cEnd } = c.metadata;
    if (fromBlock! > cEnd || toBlock! < cStart) continue;

    const filtered: any[] = [];
    for (let j = 0; j < c.logs.length; j++) {
      const item = c.logs[j];
      if (item.blockNumber >= fromBlock! && item.blockNumber <= toBlock!) {
        filtered.push(transformLog(item));
      }
    }

    if (processor) await processor(filtered);
    // Always include filtered logs in the return value, even when a processor is provided
    for (let j = 0; j < filtered.length; j++) out.push(filtered[j]);
  }

  return out;

  /* ----------------------------------------------------------------------- */
  /*                         Internal helper functions                       */
  /* ----------------------------------------------------------------------- */

  async function addLogsToCache(fromBlock: number, toBlock: number) {
    const dbgKey = `getLogs-${chain}-${topic}-${target}_${Math.random()}-${fromBlock}-${toBlock}`;
    if (debugMode) debugLog("adding logs to cache:", fromBlock, toBlock);

    if (fromBlock > toBlock) return;

    const buffer = getCacheBuffer(toBlock - fromBlock + 1, maxBlockRange);
    fromBlock = Math.max(fromBlock - buffer, 0); // avoid negative block

    // the forward buffer must not run past the chain head. Several RPCs reject a range that ends
    // beyond their latest block outright, and since every RPC in the pool rejects it the whole call
    // fails. If the head cannot be read (halted chain, provider error) keep the previous behaviour.
    let head: number | undefined
    try { head = await getBlockNumber(chain) } catch (e) { }
    toBlock = getBufferedToBlock(toBlock, head, buffer);

    if (debugMode) console.time(dbgKey);

    const newLogs = await fetchLogs(fromBlock, toBlock);

    if (debugMode) {
      console.timeEnd(dbgKey);
      debugLog("Logs pulled", chain, target, newLogs.length);
    }

    caches.push({ logs: newLogs, metadata: { fromBlock, toBlock } });
    caches.sort((a, b) => a.metadata.fromBlock - b.metadata.fromBlock);

    // merge overlapping or adjacent ranges
    const merged: logCache[] = [caches[0]];
    for (let i = 1; i < caches.length; i++) {
      const c = caches[i];
      const last = merged[merged.length - 1];
      if (last.metadata.toBlock + 1 === c.metadata.fromBlock) {
        // strictly adjacent ranges cannot share blocks: validate and append in O(|c.logs|) instead of O(N) Set dedup
        for (let j = 0; j < c.logs.length; j++) {
          const item = c.logs[j];
          if (
            !(
              Object.prototype.hasOwnProperty.call(item, "logIndex") ||
              Object.prototype.hasOwnProperty.call(item, "index")
            ) ||
            !Object.prototype.hasOwnProperty.call(item, "transactionHash")
          ) {
            debugLog("Missing crucial field", item);
            throw new Error("Missing crucial field: logIndex/index");
          }
          last.logs.push(item);
        }
        last.metadata.toBlock = c.metadata.toBlock;
      } else if (last.metadata.toBlock >= c.metadata.fromBlock) {
        last.metadata.toBlock = Math.max(last.metadata.toBlock, c.metadata.toBlock);
        last.logs = dedupLogs(last.logs, c.logs);
      } else {
        merged.push(c);
      }
    }
    caches = merged;

    if (!skipCache) {
      const storeCaches = limitCacheSize(caches, `target=${target} topic=${topic} fromBlock=${fromBlock} toBlock=${toBlock}`)

      // we are skipping compression by default, so reads & writes are faster
      await writeCache(getFile(), { caches: storeCaches, version: currentVersion }, { skipR2CacheWrite: !cacheInCloud, skipCompression: !cacheInCloud })
    }
  }

  async function fetchLogs(fromBlock: number, toBlock: number): Promise<EventLog[]> {
    if (indexerFillsCache) {
      try {
        return await getIndexerLogs({
          ...options, chain, target, topics, fromBlock, toBlock,
          targets: undefined, fromTimestamp: undefined, toTimestamp: undefined,
          all: true, flatten: true, processor: undefined, collect: undefined, offset: 0, limit: undefined,
          eventAbi: undefined, entireLog: true, parseLog: false, onlyArgs: false,
          cacheInCloud: false, skipCache: true,
        });
      } catch (e) {
        debugLog("Error in indexer getLogs", (e as Error).message);
        if (onlyIndexer || isDeterministicIndexerClientError(e)) throw e;
      }
    }
    if (maxBlockRange && (toBlock - fromBlock + 1) > maxBlockRange) {
      const chunks: EventLog[] = [];
      for (let cur = fromBlock; cur <= toBlock; cur += maxBlockRange) {
        const end = Math.min(cur + maxBlockRange - 1, toBlock);
        const { output } = await getLogsV1({ chain, target: target!, topic: topic as string, keys, topics, fromBlock: cur, toBlock: end });
        for (let i = 0; i < output.length; i++) chunks.push(output[i]);
      }
      return chunks;
    }
    const { output } = await getLogsV1({ chain, target: target!, topic: topic as string, keys, topics, fromBlock, toBlock });
    return output;
  }

  function dedupLogs(...arr: EventLog[][]) {
    const seen = new Set<string>();
    const out: EventLog[] = [];
    for (let a = 0; a < arr.length; a++) {
      const list = arr[a];
      for (let idx = 0; idx < list.length; idx++) {
        const i = list[idx];
        if (
          !(
            Object.prototype.hasOwnProperty.call(i, "logIndex") ||
            Object.prototype.hasOwnProperty.call(i, "index")
          ) ||
          !Object.prototype.hasOwnProperty.call(i, "transactionHash")
        ) {
          debugLog("Missing crucial field", i);
          throw new Error("Missing crucial field: logIndex/index");
        }
        const key = `${i.transactionHash}-${(i as any).logIndex ?? i.index}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(i);
      }
    }
    return out;
  }

  async function _getCache(): Promise<logCache[]> {
    const key = getFile();
    const def: logCache[] = [];
    if (skipCache) return def;

    let cache = await readCache(key, { skipR2Cache: !cacheInCloud, skipCompression: !cacheInCloud, })

    if (!cache.caches || !cache.caches.length || cache.version !== currentVersion)
      return def

    return cache.caches
  }

  function getFile() {
    return getCacheKeyForTarget(chain, target, topics, keys);
  }
}

function getCacheKeyForTarget(chain: string, target: Address | undefined, topics: GetLogsTopics | undefined, keys: string[]) {
  let extraKey = topics?.join("-").toLowerCase();
  if (!extraKey) throw new Error("extraKey is required");
  if (keys.length) extraKey += "-" + keys.join("-").toLowerCase();
  let file = `${target?.toLowerCase() ?? null}-${extraKey}`;

  const normalKeyLength = '0x27e5cb712334e101b3c232eb0be198baaa595f5f-0xe8137aa901976cc8eaf1cef5dec491873faadc99d9720ccaec95673294a9d7c5-uncompressed'.length;

  // sometimes, there is a lot of topics and we hit the file name length limit
  if (file.length > normalKeyLength)
    file = getHash(file);

  return `event-logs/${chain}/${file}`;
}

/* -------------------------------------------------------------------------- */
/*                           Utility helpers exported                         */
/* -------------------------------------------------------------------------- */

// the log count that fits the same byte budget the size check uses, so a wide log trims before the flat cap
export function maxLogsForStorage(bytesPerLog: number, cap = 200_000, budgetMB = 300): number {
  if (!bytesPerLog || bytesPerLog < 1) return cap
  return Math.max(1, Math.min(cap, Math.floor((budgetMB * 1024 * 1024) / bytesPerLog)))
}

function limitCacheSize(caches: logCache[], label: string): logCache[] {
  let randomLogLength = 0
  const totalLogCount = caches.reduce((acc, c) => {
    if (c.logs.length) randomLogLength = JSON.stringify(c.logs[0]).length
    return acc + c.logs.length
  }, 0);
  const fileSizeInMB = (totalLogCount * randomLogLength) / (1024 * 1024)
  if (fileSizeInMB <= 300) return caches
  const maxLogs = maxLogsForStorage(randomLogLength)
  console.log(`getLogs: large cache size detected ${totalLogCount} logs size: ${fileSizeInMB}MB, retaining only the latest ${maxLogs} logs to limit memory usage ${label}`);
  return trimCachesForStorage(caches, maxLogs)
}

// keeps the newest range and at most maxLogs of its logs, narrowing the metadata to match what is kept
export function trimCachesForStorage(caches: logCache[], maxLogs = 200_000): logCache[] {
  if (!caches.length) return caches

  let trimmed = caches
  if (caches.length > 1) {
    let cacheWithLatestFromBlock = caches[0]
    for (const c of caches) {
      if (c.metadata.fromBlock > cacheWithLatestFromBlock.metadata.fromBlock) {
        cacheWithLatestFromBlock = c
      }
    }
    trimmed = [cacheWithLatestFromBlock]
  }

  return trimmed.map(c => {
    const clone: any = { logs: c.logs, metadata: { ...c.metadata } }
    if (c.logs.length > maxLogs) {
      const sorted = [...c.logs].sort((a: any, b: any) => b.blockNumber - a.blockNumber)
      const oldestKept = sorted[maxLogs - 1].blockNumber
      const splitInsideBlock = maxLogs < sorted.length && sorted[maxLogs].blockNumber === oldestKept
      if (!splitInsideBlock) {
        clone.logs = sorted.slice(0, maxLogs)
        clone.metadata.fromBlock = oldestKept
      } else {
        // the cut landed inside oldestKept, so drop it: claiming to cover a block we only hold part
        // of would make every later read of this range silently under-report that block
        let endWhole = maxLogs - 1
        while (endWhole > 0 && sorted[endWhole - 1].blockNumber === oldestKept) endWhole--
        if (endWhole > 0) {
          clone.logs = sorted.slice(0, endWhole)
          clone.metadata.fromBlock = oldestKept + 1
        } else {
          // the budget does not stretch to one block, keep that block whole rather than lie about it
          let endBlock = maxLogs
          while (endBlock < sorted.length && sorted[endBlock].blockNumber === oldestKept) endBlock++
          clone.logs = sorted.slice(0, endBlock)
          clone.metadata.fromBlock = oldestKept
        }
      }
    }
    return clone
  })
}

const filterTopicCache = new Map<string, string>();
const eventInterfaceStrCache = new Map<string, { iface: Interface; event: EventFragment | null }>();
const eventInterfaceObjCache = new WeakMap<object, { iface: Interface; event: EventFragment | null }>();

function getCachedEventInterface(eventAbi: string | any): { iface: Interface; event: EventFragment | null } {
  if (typeof eventAbi === "string") {
    let cached = eventInterfaceStrCache.get(eventAbi);
    if (!cached) {
      const iface = new Interface([eventAbi]);
      const event = (iface.fragments.find(f => f.type === "event") as EventFragment) ?? null;
      cached = { iface, event };
      if (eventInterfaceStrCache.size >= 5000) eventInterfaceStrCache.clear();
      eventInterfaceStrCache.set(eventAbi, cached);
    }
    return cached;
  }
  if (eventAbi && typeof eventAbi === "object") {
    let cached = eventInterfaceObjCache.get(eventAbi);
    if (!cached) {
      const iface = new Interface([eventAbi]);
      const event = (iface.fragments.find(f => f.type === "event") as EventFragment) ?? null;
      cached = { iface, event };
      eventInterfaceObjCache.set(eventAbi, cached);
    }
    return cached;
  }
  const iface = new Interface([eventAbi]);
  const event = (iface.fragments.find(f => f.type === "event") as EventFragment) ?? null;
  return { iface, event };
}

export function toFilterTopic(topic: string): string {
  if (topic.startsWith("0x")) return topic;
  const cached = filterTopicCache.get(topic);
  if (cached) return cached;
  const fragment = EventFragment.from(topic);
  const hashed = id(fragment.format());
  if (filterTopicCache.size >= 5000) filterTopicCache.clear();
  filterTopicCache.set(topic, hashed);
  return hashed;
}

export type logCache = {
  logs: EventLog[];
  metadata: { fromBlock: number; toBlock: number };
};

export default getLogs;

/* -------------------------------------------------------------------------- */
/*                         getLogParams                                       */
/* -------------------------------------------------------------------------- */

type GetLogsParamsResponse = {
  chain: string;
  fromBlock: number;
  toBlock: number;
  target?: Address;
  topic: string;
  iface?: Interface;
  transformLog: (log: any) => any;
  topics?: GetLogsTopics;
  topic1?: string;
  topic2?: string;
  topic3?: string;
};

export async function getLogParams(
  options: GetLogsOptions | IndexerGetLogsOptions,
  isIndexerCall = false
): Promise<GetLogsParamsResponse> {
  let {
    target,
    chain = "ethereum",
    fromBlock,
    toBlock,
    fromTimestamp,
    toTimestamp,
    eventAbi,
    topic,
    topics,
    extraTopics,
    entireLog = false,
    onlyArgs = false,
    targets = [],
    noTarget = false,
    parseLog = false,
    allowParseFailure = false,
    processor,
    flatten = false,
  } = options;

  let parseLogWasImplicit = false;
  let parseFailureWarned = false;
  if (eventAbi && !Object.prototype.hasOwnProperty.call(options, "parseLog")) {
    parseLog = true;
    parseLogWasImplicit = true;
  }

  // keep raw log if entireLog=true
  if (entireLog) onlyArgs = false;

  if (processor && targets.length > 1 && !flatten)
    throw new Error("processor is not supported with multiple targets when flatten=false");

  if (!fromBlock && !fromTimestamp)
    throw new Error("fromBlock or fromTimestamp is required");
  if (!toBlock && !toTimestamp)
    throw new Error("toBlock or toTimestamp is required");

  if (!fromBlock && !toBlock) {
    ;[fromBlock, toBlock] = await Promise.all([
      getBlockNumber(chain, fromTimestamp),
      getBlockNumber(chain, toTimestamp),
    ]);
  } else if (!fromBlock) {
    fromBlock = await getBlockNumber(chain, fromTimestamp);
  } else if (!toBlock) {
    toBlock = await getBlockNumber(chain, toTimestamp);
  }
  if (!fromBlock || !toBlock)
    throw new Error("fromBlock and toBlock must be > 0");

  if (!noTarget && !target && !targets.length)
    throw new Error(
      'target|targets is required or set the flag "noTarget" to true'
    );

  if (!noTarget) {
    if (target) assertValidLogTarget(target, chain);
    if (targets.length) {
      for (let i = 0; i < targets.length; i++) assertValidLogTarget(targets[i], chain);
    }
  }

  let iface: Interface | undefined;
  let event: EventFragment | null = null;
  if (eventAbi) {
    const cached = getCachedEventInterface(eventAbi);
    iface = cached.iface;
    event = cached.event;
  }

  if (!topics?.length) {
    if (topic) topic = toFilterTopic(topic);
    else if (event) topic = event.topicHash;
    else if (eventAbi) topic = toFilterTopic(eventAbi);
    else
      throw new Error("eventAbi | topic | topics are required");
    topics = [topic];
    if (extraTopics) topics.push(...extraTopics);
  }
  if (topics?.length) topic = topics[0] as string;

  function transformLog(log: any) {
    // normalize indexer payload
    if (isIndexerCall) {
      log.address = log.source;
      // Preserve logIndex/index if already set by normalizeLog, otherwise set from log_index
      if (log.logIndex === undefined && log.index === undefined) {
        log.logIndex = log.log_index;
        log.index = log.log_index;
      }
      log.transactionHash = log.transaction_hash;
      log.blockNumber = parseInt(log.block_number);

      // Ensure topics are properly formatted
      const topics = [log.topic0, log.topic1, log.topic2, log.topic3]
        .filter(Boolean)
        .map(padTopic32);

      // Ensure first topic (event signature) is present
      if (!topics[0]) {
        return log;
      }

      log.topics = topics;

      // Store original topics for later use
      log._originalTopics = {
        topic0: log.topic0,
        topic1: log.topic1,
        topic2: log.topic2,
        topic3: log.topic3
      };

      // Store original transaction hash
      log._originalTransactionHash = log.transaction_hash;

      // Only delete fields that are not needed for parsing
      [
        "chain",
        "log_index",
      ].forEach((k) => delete log[k]);
    }

    if (log.blockNumber === undefined && log.block_number !== undefined)
      log.blockNumber = parseInt(log.block_number);

    if ((entireLog && !parseLog) || !iface) {
      return log;
    }

    // Restore topics if they were lost
    if (!log.topics && log._originalTopics) {
      log.topics = [log._originalTopics.topic0, log._originalTopics.topic1, log._originalTopics.topic2, log._originalTopics.topic3]
        .filter(Boolean)
        .map(padTopic32);
    }

    // Restore transaction hash if it was lost
    if (!log.transactionHash && log._originalTransactionHash) {
      log.transactionHash = log._originalTransactionHash;
    }

    let parsed: any = null;
    if (!iface) {
      log.args = undefined;
    } else {
      const parseFailureTolerated = allowParseFailure || (entireLog && parseLogWasImplicit);
      try {
        parsed = iface.parseLog(log);
      } catch (e) {
        if (!parseFailureTolerated) throw e;
        parsed = null;
      }
      if (!parsed && !parseFailureTolerated)
        throw new Error(`Failed to parse log: ${JSON.stringify(log.transactionHash)}`);
      // keep tolerated failures visible (once per call)
      if (!parsed && !allowParseFailure && !parseFailureWarned) {
        parseFailureWarned = true;
        console.warn(
          `[sdk.getLogs] some logs did not decode against the provided eventAbi and were returned without .args ` +
          `(chain=${chain}, topic0=${topic}, firstTx=${log.transactionHash}). ` +
          `Pass parseLog: true to make this an error, or allowParseFailure: true to silence this warning.`
        );
      }

      // Enrich args with named properties to match Viem output structure
      if (parsed?.args && event && iface) {
        log.args = enrichEthersArgsWithNamedProperties(parsed.args, event, iface);
      } else {
        log.args = parsed?.args;
      }
    }
    if (entireLog) log.parsedLog = parsed;

    return onlyArgs ? log.args : log;
  }

  return {
    chain,
    fromBlock,
    toBlock,
    target,
    topic: topic!,
    topic1: topics[1] as string,
    topic2: topics[2] as string,
    topic3: topics[3] as string,
    iface,
    transformLog,
    topics,
  };
}
