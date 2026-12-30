import { getProvider, Chain } from "../general";
import { fetchJson, formError, getProviderUrl, } from "./common";
import { debugLog } from "./debugLog";
import { isCosmosChain, getCosmosProvider } from "./cosmos";
import { getTempLocalCache, ONE_WEEK } from "./cache";
import pLimit from 'p-limit';
import { getParallelGetBlocksLimit, ENV_CONSTANTS, shouldSkipBlockValidation, getBlockServiceUrl } from "./env";

const defaultChains = ["avax", "bsc", "polygon", "arbitrum"] as Chain[]
export const chainsForBlocks = defaultChains;
const blockRetries = 3;

export async function getChainBlocks(timestamp: number | undefined, chains: Chain[] = defaultChains) {
  const chainBlocks = {} as {
    [chain: string]: number;
  };
  const setBlock = async (chain: Chain) => chainBlocks[chain] = await getBlockNumber(chain, timestamp)
  await Promise.all(chains.map(setBlock));
  return chainBlocks;
}

export async function getBlocks(timestamp: number, chains: Chain[] | undefined = undefined) {
  chains = chains?.filter(i => i !== 'ethereum')
  const [ethBlock, chainBlocks] = await Promise.all([getBlockNumber('ethereum', timestamp), getChainBlocks(timestamp, chains)]);
  chainBlocks['ethereum'] = ethBlock;
  return {
    ethereumBlock: ethBlock,
    chainBlocks,
  };
}

export async function getCurrentBlocks(chains: Chain[] | undefined = undefined) {
  if (chains)
    chains = chains.filter(i => i !== "ethereum")

  const [block, chainBlocks] = await Promise.all([getBlock('ethereum'), getChainBlocks(undefined, chains)]);
  chainBlocks['ethereum'] = block.block;
  return {
    timestamp: block.timestamp,
    ethereumBlock: block.block,
    chainBlocks,
  };
}

function isDeterministicBlockError(e: any): boolean {
  const msg = getErrorText(e)
  return /is in the future|before the earliest available block|not after the requested timestamp|more than 1 hour away|No RPCs available/i.test(msg)
}

export async function getBlock(chain: Chain, timestamp?: number, options: LookupBlockOptionalParams = {}): Promise<Block> {
  if (!timestamp)
    return getCurrentChainBlock(chain)

  let error
  for (let i = 0; i < blockRetries; i++) {
    try {
      let res = await lookupBlock(timestamp!, { ...options, chain, })
      return res
    } catch (e) {
      error = e
      if (isDeterministicBlockError(e)) break
    }
  }
  throw error
}

export async function getBlockNumber(chain: Chain, timestamp?: number): Promise<number> {
  return (await getBlock(chain, timestamp)).block
}

const refreshInterval = 1000 * 60 * 1; // 1 minute
export function getCurrentChainBlock(chain: Chain = 'ethereum'): Promise<Block> {
  const { timestamp, } = currentChainBlockCache[chain] || {}
  const currentTimestamp = Date.now()
  if (!timestamp || currentTimestamp - timestamp > refreshInterval) {
    currentChainBlockCache[chain] = {
      timestamp: currentTimestamp,
      promise: _getCurrentChainBlock()
    }
  }
  return currentChainBlockCache[chain].promise

  async function _getCurrentChainBlock() {
    try {
      const provider = getExtraProvider(chain);
      const { number, timestamp, } = await provider.getBlock('latest') as any
      const response = { block: number, timestamp, number }
      validateCurrentBlock(response, chain)
      currentChainBlockCache[chain] = { timestamp: currentTimestamp, promise: response }
      return response // we are interested only in these fields
    } catch (e) {
      delete currentChainBlockCache[chain]
      if ((e as any)?.message?.includes?.("Last block of chain")) throw e
      throw formError(e)
    }
  }
}


interface TimestampBlock {
  number: number;
  timestamp: number;
}

const algorandBlockProvider = {
  getBlock: async (height: number | "latest"): Promise<TimestampBlock> => {
    if (height !== 'latest')
      return fetchJson(`https://algoindexer.algoexplorerapi.io/v2/blocks/${height}`)
        .then((block: any) => ({
          number: block.round,
          timestamp: block.timestamp
        }))
    return fetchJson('https://algoindexer.algoexplorerapi.io/health')
      .then((block: any) => algorandBlockProvider.getBlock(block.round))
  }
};

async function fetchBlockFromProvider(
  height: number | "latest",
  chain: string | undefined,
  skipCache = false
) {
  const resolvedChain = chain ?? "ethereum";
  if (!skipCache && typeof height === "number") {
    const cached = blockTimeCache[resolvedChain]?.[height];
    if (cached) return cached;
  }
  const provider = getExtraProvider(resolvedChain);
  const block = await provider.getBlock(height);
  if (block === null) {
    throw new Error(`Can't get block of chain ${resolvedChain}`);
  }
  return block;
}

function getExtraProvider(chain = "ethereum") {
  if (isCosmosChain(chain))  // maybe check if it is also an evm chain?
    return getCosmosProvider(chain)
  if (chain === "algorand")
    return algorandBlockProvider;

  return getProvider(chain as any);
}

export const getLatestBlock = getCurrentChainBlock

const intialBlocks = {
  planq: 14000000,
  sei: 150023881,
  terra: 4724001,
  crab: 4969901
} as {
  [chain: string]: number | undefined;
};

// pruned nodes don't serve old blocks, we find the earliest available block per chain and remember it for this process
const earliestAvailableBlock: {
  [chain: string]: number | undefined
} = {}
const prunedBlockBuffer = 1000 // pruning keeps moving forward, so stay a bit ahead of the reported height

// known formats:
//   sei:                    "requested height 150022713 has been pruned; earliest available is 229666772"
//   sei (pre evm):          "EVM is only supported from block 79123881 onwards"
//   publicnode:             "pruned history unavailable: requested 100, earliest available 51000000"
//   cosmos/tendermint/evm:  "height 100 is not available, lowest height is 47180386" (often in error.data)
// both patterns need a block/height/available word next to the number, so unrelated numbers in error pages don't match
const earliestBlockPatterns = [
  /(?:earliest|lowest|oldest)\s+(?:available\s+(?:block\s+|height\s+)?|(?:block|height)\s+)(?:number\s+)?(?:is\s+|:\s*|=\s*)?#?(\d+)/i,
  /(?:supported|available)\s+(?:from|since|after)\s+(?:block|height)\s+#?(\d+)/i,
]

// the node's message sits in different fields depending on who wrapped the error (ethers, axios, formError, llamaRPCError)
const errorMessageFields = ['message', 'shortMessage', 'reason', 'data', '_underlyingError', 'error', 'info', 'response', 'errors']

function getErrorText(e: any, depth = 0): string {
  if (typeof e === 'string') return e
  if (!e || typeof e !== 'object' || depth > 5) return '' // llamaRPCError: errors[i].error.message sits 4 deep
  if (Array.isArray(e)) return e.map(i => getErrorText(i, depth + 1)).filter(Boolean).join(' ')
  return errorMessageFields
    .map(key => getErrorText(e[key], depth + 1))
    .filter(Boolean)
    .join(' ')
}

function getEarliestAvailableFromError(e: any, requested: number): number | undefined {
  const text = getErrorText(e)
  const found = earliestBlockPatterns
    .map(pattern => text.match(pattern)?.[1])
    .filter(Boolean)
    .map(Number)
    .filter(block => block > requested)
  return found.length ? Math.max(...found) : undefined
}

// true only when the node says the block doesn't exist for it, transient errors (timeouts, 429s) are not pruning
function isMissingBlockError(e: any): boolean {
  const text = getErrorText(e)
  return /Can't get block of chain|not found|not available|pruned|missing trie node|does not have this data|unknown block|no block/i.test(text)
}

// last resort for nodes that return null/not found without telling where the history starts
async function searchEarliestAvailableBlock(low: number, chain: string): Promise<number | undefined> {
  const { number: latest } = await getLatestBlock(chain)
  let hi = latest - prunedBlockBuffer
  if (hi <= low || !(await isBlockAvailable(hi))) return // node is broken, not pruned
  while (hi - low > prunedBlockBuffer) {
    const mid = Math.floor((low + hi) / 2)
    if (await isBlockAvailable(mid)) hi = mid
    else low = mid
  }
  return hi

  // we only get here after the node confirmed pruning, so a failure in the pruned region is most likely pruning too
  // (sei answers "method handler crashed" for blocks just above its reported horizon); retry once to rule out a blip
  async function isBlockAvailable(block: number, retry = true): Promise<boolean> {
    try {
      // always query the node directly: a week-old file cache entry could hide a pruned block
      const res = await fetchBlockFromProvider(block, chain, true)
      addBlockToCache(chain, res)
      return true
    } catch (e) {
      const earliest = getEarliestAvailableFromError(e, block)
      if (earliest) low = Math.max(low, earliest - 1) // node told us, skip ahead
      else if (!isMissingBlockError(e) && retry) return isBlockAvailable(block, false)
      return false
    }
  }
}

// fetches the given block, or the earliest available block if the node has pruned it
async function fetchAvailableBlock(low: number, chain: string) {
  low = Math.max(low, earliestAvailableBlock[chain] ?? 0) // already known to be pruned, don't ask again
  let originalError
  // a few hops: sei first reports the evm start block, then the pruned height
  for (let i = 0; i < 3; i++) {
    try {
      return await fetchBlockFromProvider(low, chain)
    } catch (e) {
      originalError = originalError ?? e
      const earliest = getEarliestAvailableFromError(e, low)
      if (!earliest) break
      low = earliestAvailableBlock[chain] = earliest + prunedBlockBuffer
      debugLog(`chain: ${chain} block is pruned, using earliest available block ${low}`)
    }
  }

  // only search when the node says the block is missing, anything else is a transient failure
  if (!isMissingBlockError(originalError)) throw originalError

  // parallel probes can all land in the pruned range, run a single search per chain
  if (!earliestBlockSearches[chain]) {
    earliestBlockSearches[chain] = searchEarliestAvailableBlock(low, chain)
      .catch(() => undefined)
      .finally(() => delete earliestBlockSearches[chain])
  }
  const earliest = await earliestBlockSearches[chain]
  if (!earliest) throw originalError
  if ((earliestAvailableBlock[chain] ?? 0) < earliest + prunedBlockBuffer) {
    earliestAvailableBlock[chain] = earliest + prunedBlockBuffer
    debugLog(`chain: ${chain} block is pruned, found earliest available block ${earliestAvailableBlock[chain]} by searching`)
  }
  return fetchBlockFromProvider(earliestAvailableBlock[chain]!, chain)
}

const earliestBlockSearches: {
  [chain: string]: Promise<number | undefined> | undefined
} = {}

type ChainBlockCache = {
  [chain: string]: {
    [block: number]: TimestampBlock
  }
}
let lastBlockCacheSave = Date.now()
const blockCacheSaveInterval = 1000 * 60 * 5; // 5 minutes 

const { data: blockTimeCache, saveCacheFile: saveBlockCacheFile }: { data: ChainBlockCache, saveCacheFile: Function } = getTempLocalCache({ file: 'BlockCache-v1.json', defaultData: {}, clearAfter: ONE_WEEK, returnWithSaveFunction: true });

function validateCurrentBlock(block: Block, chain: Chain = 'ethereum') {
  // sometimes the chain is halted or facing issues, so we skip the validation for those chains
  if (shouldSkipBlockValidation(chain)) return;

  const provider = getExtraProvider(chain);
  const now = Math.floor(Date.now() / 1000)
  const minutesDiff = Math.floor((now - block.timestamp) / 60)
  if (minutesDiff > 60)
    throw new Error(`Last block for ${chain} is ${minutesDiff} minutes behind (${new Date(block.timestamp * 1000)}). Provider is "${getProviderUrl(provider)}"`)
}

type LookupBlockOptionalParams = {
  chain?: Chain | "kava" | "algorand",
  allowedTimeRange?: number, // 0: the local search returns the last block at or before the timestamp
  acceptableBlockImprecision?: number,
}

const chainLimiters: any = {}

function getChainLimiter(chain: string) {
  if (!chainLimiters[chain]) chainLimiters[chain] = createLimiter(chain)
  return chainLimiters[chain]

  function createLimiter(chain: string) {
    return pLimit(getParallelGetBlocksLimit(chain))
  }
}

// concurrent lookups for the same chain & timestamp share one search
const inflightLookups: {
  [key: string]: Promise<Block> | undefined
} = {}

function getFloorBlockForChain(chain: string, head?: TimestampBlock) {
  let floor = intialBlocks[chain] ?? 100
  const envLowValue = process.env[`${chain.toUpperCase()}_BLOCK_LOW`]
  if (envLowValue) floor = parseInt(envLowValue)
  floor = Math.max(floor, earliestAvailableBlock[chain] ?? 0)
  if (head && earliestAvailableBlockRange[chain]) floor = Math.max(floor, head.number - earliestAvailableBlockRange[chain]!)
  return floor
}

function getCachedBoundsForChain(chain: string, timestamp: number, exact: boolean) {
  const cache = getChainBlockTimeCache(chain)
  let low: TimestampBlock | undefined
  let high: TimestampBlock | undefined
  for (const key in cache) {
    const entry = cache[key]
    if (entry.timestamp <= timestamp) {
      if (exact) {
        // a cached exact answer and the block after it close the bracket, so a repeated lookup needs no call
        if (!low || entry.number > low.number) low = entry
      } else {
        if (!low || entry.timestamp > low.timestamp) low = entry
      }
    } else if (entry.timestamp > timestamp) {
      if (!high || entry.timestamp < high.timestamp) high = entry
    }
  }
  return { low, high }
}

function lookupBlockFromCache(
  chain: string,
  timestamp: number,
  allowedTimeRange: number,
  acceptableBlockImprecision: number
): Block | undefined {
  if (chain === 'waves' || earliestAvailableBlockRange[chain]) return undefined
  const exact = allowedTimeRange === 0
  const floor = getFloorBlockForChain(chain)
  const { low: rawLow, high } = getCachedBoundsForChain(chain, timestamp, exact)
  const low = rawLow && rawLow.number >= floor ? rawLow : undefined

  if (exact) {
    if (!low || !high || high.number - low.number > 1) return undefined
    if (Math.abs(low.timestamp - timestamp) > 3600 && chain !== 'bsc' && !shouldSkipBlockValidation(chain)) return undefined
    return { number: low.number, block: low.number, timestamp: low.timestamp }
  }

  // Require a cached upper bound after `timestamp` (matching _lookupBlock's `!highBlock` check)
  // so near-now lookups still consult the chain head instead of returning an older cached block.
  if (!high) return undefined
  let best: TimestampBlock | undefined = low
  if (!best || Math.abs(high.timestamp - timestamp) < Math.abs(best.timestamp - timestamp)) best = high
  const imprecision = Math.abs(best.timestamp - timestamp)
  const preciseEnough = imprecision <= allowedTimeRange || (!!low && high.number - low.number <= acceptableBlockImprecision)
  if (!preciseEnough) return undefined
  if (imprecision > 3600 && chain !== 'bsc' && !shouldSkipBlockValidation(chain)) return undefined
  return { number: best.number, block: best.number, timestamp: best.timestamp }
}

export async function lookupBlock(timestamp: number, extraParams?: LookupBlockOptionalParams): Promise<Block> {
  const { chain = "ethereum", allowedTimeRange = 5 * 60, acceptableBlockImprecision = 10 } = extraParams ?? {};
  if (timestamp > Date.now() / 1000)
    throw new Error(`Requesting for block in the future ${timestamp} is in the future, current time is ${Math.floor(Date.now() / 1000)}`);
  const cached = lookupBlockFromCache(chain, timestamp, allowedTimeRange, acceptableBlockImprecision)
  if (cached) return cached
  const key = [chain, timestamp, allowedTimeRange, acceptableBlockImprecision].join(':')
  if (!inflightLookups[key]) {
    const limiter = getChainLimiter(chain)
    inflightLookups[key] = lookupBlockFromService(timestamp, extraParams)
      .then(block => block ?? limiter(() => _lookupBlock(timestamp, extraParams)))
      .finally(() => delete inflightLookups[key])
  }
  return inflightLookups[key]!
}

const blockServiceRoundSeconds = 300 // route selection threshold for default vs /precise
const blockServiceBucketSeconds = 60 // matches block-service default ROUND_SECONDS ?? 60
const blockServiceTimeout = 5_000
const blockServiceMaxFailures = 3
const blockServicePauseDuration = 1000 * 60 * 5 // after repeated failures, go straight to the local search for a while
const blockServiceUnsupportedTtl = 1000 * 60 * 60 // remember chains block-service does not support (HTTP 400/404)
let blockServiceFailures = 0
let blockServicePausedUntil = 0
const blockServiceUnsupportedChains: { [chain: string]: number } = {}

// ask the block-service when BLOCK_SERVICE_URL is set, any failure falls back to the local search
async function lookupBlockFromService(timestamp: number, extraParams?: LookupBlockOptionalParams): Promise<Block | undefined> {
  const serviceUrl = getBlockServiceUrl()
  if (!serviceUrl || Date.now() < blockServicePausedUntil) return
  const { chain = "ethereum", allowedTimeRange = 5 * 60 } = extraParams ?? {}
  if (chain === 'waves') return
  if ((blockServiceUnsupportedChains[chain] ?? 0) > Date.now()) return
  const route = allowedTimeRange >= blockServiceRoundSeconds ? '' : '/precise'
  const queryTs = route === ''
    ? Math.floor(timestamp / blockServiceBucketSeconds) * blockServiceBucketSeconds
    : timestamp
  try {
    const { block, timestamp: blockTimestamp } = await fetchJson(`${serviceUrl}/block/${chain}/${queryTs}${route}`, { timeout: blockServiceTimeout })
    if (!Number.isInteger(block) || !Number.isInteger(blockTimestamp)) throw new Error('bad response')
    // same guard as the local search: a wildly off answer is worse than no answer
    if (blockTimestamp > timestamp || timestamp - blockTimestamp > 3600) throw new Error(`block ${block} (${blockTimestamp}) is too far from ${timestamp}`)
    blockServiceFailures = 0
    addBlockToCache(chain, { number: block, timestamp: blockTimestamp })
    return { block, number: block, timestamp: blockTimestamp }
  } catch (e: any) {
    const status = e?.response?.status ?? e?.status
    // 400/404 means this chain (or timestamp) is unsupported by block-service — never trip the global outage pause for all chains.
    if (status === 400 || status === 404) {
      if (/unknown|unsupported|not found/i.test(String(e?.response?.data?.error ?? e?.message ?? '')) || status === 404) {
        blockServiceUnsupportedChains[chain] = Date.now() + blockServiceUnsupportedTtl
      }
      debugLog(`block-service does not cover ${chain} ${timestamp} (HTTP ${status}), falling back to local search`)
      return
    }
    if (++blockServiceFailures >= blockServiceMaxFailures) {
      blockServicePausedUntil = Date.now() + blockServicePauseDuration
      blockServiceFailures = 0
    }
    debugLog(`block-service lookup failed for ${chain} ${timestamp}, falling back to local search: ${e?.message ?? e}`)
  }
}

function getChainBlockTimeCache(chain: string) {
  if (!blockTimeCache[chain])
    blockTimeCache[chain] = {}

  return blockTimeCache[chain]
}

// every lookup scans all the cached blocks of its chain without yielding, so an unlimited cache ends up blocking a long running process
const maxCachedBlocksPerChain = 5_000
// lookups answered from the cache add no block, so a saved file over the limit has to be cut down here
for (const chain in blockTimeCache) {
  const cache = blockTimeCache[chain]
  const keys = Object.keys(cache)
  if (keys.length > maxCachedBlocksPerChain)
    blockTimeCache[chain] = Object.fromEntries(keys.slice(-maxCachedBlocksPerChain).map(key => [key, cache[+key]]))
}

// object keys are sorted by block number, this keeps the order in which blocks were added
const cachedBlockNumbers: {
  [chain: string]: Set<number> | undefined
} = {}

function addBlockToCache(chain: string, block: TimestampBlock) {
  const { number, timestamp } = block
  const cache = getChainBlockTimeCache(chain)
  const numbers = cachedBlockNumbers[chain] ??= new Set(Object.keys(cache).map(Number))
  cache[number] = { number, timestamp, }
  numbers.add(number)
  if (numbers.size > maxCachedBlocksPerChain) {
    const oldest = numbers.values().next().value!
    numbers.delete(oldest)
    delete cache[oldest]
  }

  // save the block cache every 5 minutes
  if (Date.now() - lastBlockCacheSave > blockCacheSaveInterval) {
    lastBlockCacheSave = Date.now()
    saveBlockCacheFile()
  }
}

const earliestAvailableBlockRange: {
  [chain: string]: number | undefined
} = {
  nibiru: 4 * 1e5,// nibiru hold only the last 400k block data
  evmos:  2 * 1e5,
}

// block time measured over the most recent blocks, a far better predictor of the near past than the all time average
const blockTimeSampleSize = 10_000
const blockTimeCacheDuration = 1000 * 60 * 60 // 1 hour
const recentBlockTimes: {
  [chain: string]: { blockTime: number, updatedAt: number } | undefined
} = {}

async function getRecentBlockTime(chain: string, anchor: TimestampBlock, floor: number, onBlock: (block: TimestampBlock) => void): Promise<number> {
  const cached = recentBlockTimes[chain]
  if (cached && Date.now() - cached.updatedAt < blockTimeCacheDuration) return cached.blockTime

  // reuse a cached block near the sample window when available to avoid an extra RPC call
  const cache = blockTimeCache[chain]
  if (cache) {
    let bestSample: TimestampBlock | undefined
    let bestDist = Infinity
    for (const key in cache) {
      const entry = cache[key]
      const span = anchor.number - entry.number
      if (entry.number >= floor && span >= 1_000 && span <= 50_000) {
        const dist = Math.abs(span - blockTimeSampleSize)
        if (dist < bestDist) {
          bestDist = dist
          bestSample = entry
        }
      }
    }
    if (bestSample) {
      const blockTime = (anchor.timestamp - bestSample.timestamp) / (anchor.number - bestSample.number)
      if (blockTime > 0 && isFinite(blockTime)) {
        recentBlockTimes[chain] = { blockTime, updatedAt: Date.now() }
        return blockTime
      }
    }
  }

  const sample = await fetchAvailableBlock(Math.max(floor, anchor.number - blockTimeSampleSize), chain)
  if (sample.number >= anchor.number) return 2 // pruning horizon is above the anchor, nothing to measure, rough guess, don't cache
  onBlock(sample)
  const blockTime = (anchor.timestamp - sample.timestamp) / (anchor.number - sample.number)
  if (!(blockTime > 0) || !isFinite(blockTime)) return 2 // not enough history to measure, rough guess, don't cache
  recentBlockTimes[chain] = { blockTime, updatedAt: Date.now() }
  return blockTime
}

async function _lookupBlock(
  timestamp: number,
  extraParams?: LookupBlockOptionalParams
): Promise<Block> {
  const { allowedTimeRange = 5 * 60, acceptableBlockImprecision = 10 } = extraParams ?? {};
  const chain = extraParams?.chain ?? "ethereum"
  // allowedTimeRange 0 asks for the last block at or before the timestamp, the same block whatever was looked up before
  const exact = allowedTimeRange === 0
  let time = Date.now()

  if (chain === 'waves') {
    const api = `https://nodes.wavesnodes.com/blocks/heightByTimestamp/${timestamp * 1000}`
    const data = await fetchJson(api)
    return {
      timestamp,
      block: +data.height,
      number: +data.height,
    }
  }

  const maxCalls = 30
  let calls = 0
  let lowBlock: TimestampBlock | undefined // closest known block at or before the timestamp
  let highBlock: TimestampBlock | undefined // closest known block after the timestamp
  let bestBlock: TimestampBlock | undefined
  let blockTime: number | undefined
  let lastBracketWidth = Infinity

  try {
    let floor = getFloorBlock()
    const { low: cachedLow, high: cachedHigh } = getCachedBounds()
    if (cachedLow && cachedLow.number >= floor) updateBounds(cachedLow, false)
    if (cachedHigh) updateBounds(cachedHigh, false)

    // anchor on the chain head unless the cache already has a block after the timestamp
    if (!highBlock || earliestAvailableBlockRange[chain]) {
      let head = await getLatestBlock(chain)
      if (exact && head.timestamp <= timestamp) {
        delete currentChainBlockCache[chain] // the cached head can be a minute old
        head = await getLatestBlock(chain)
      }
      // Short-circuit in case we are trying to get the current block, or the rpc head lags behind the requested time
      const headDistance = head.timestamp - timestamp
      if (exact && headDistance <= 0)
        throw new Error(`Head ${head.number} (${new Date(head.timestamp * 1000).toISOString()}) of ${chain} is not after the requested timestamp ${timestamp}, a later block can still be at or before it`)
      if (headDistance <= 0 || (headDistance < 60 * 5 && headDistance <= allowedTimeRange))
        return { block: head.number, number: head.number, timestamp: head.timestamp }
      floor = getFloorBlock(head)
      if (!highBlock || head.number < highBlock.number) updateBounds(head, false)
    }

    while (!isPreciseEnough() && calls < maxCalls) {
      floor = Math.max(floor, earliestAvailableBlock[chain] ?? 0)
      if (lowBlock && lowBlock.number < floor) lowBlock = undefined // pruned away, guesses below the floor would just repeat the horizon block
      let guesses: number[]

      if (lowBlock) {
        // bracketed: interpolate between the bounds, bisect when the previous step didn't at least halve the bracket
        const width = highBlock!.number - lowBlock.number
        if (width <= 1) break
        if (exact && width <= 5) {
          // close a tiny exact bracket in one parallel round trip instead of sequential bisections
          guesses = []
          for (let b = lowBlock.number + 1; b < highBlock!.number; b++) guesses.push(b)
        } else {
          let guess = lowBlock.number + Math.round((timestamp - lowBlock.timestamp) * width / (highBlock!.timestamp - lowBlock.timestamp))
          if (width > lastBracketWidth / 2) guess = Math.floor((lowBlock.number + highBlock!.number) / 2)
          lastBracketWidth = width
          guesses = [clamp(guess, lowBlock.number + 1, highBlock!.number - 1)]
        }
      } else {
        // only an upper bound: extrapolate back from it using the recent block time
        if (highBlock!.number <= floor) break // requested time is before the available history
        if (!blockTime) {
          const recentBlockTime = await getRecentBlockTime(chain, highBlock!, floor, block => { calls++; updateBounds(block) })
          blockTime = blockTime ?? recentBlockTime // updateBounds may have set a more local slope meanwhile, keep that
        }
        if (lowBlock) continue // the block time sample already bracketed the timestamp
        const guess = clamp(Math.round(highBlock!.number - (highBlock!.timestamp - timestamp) / blockTime), floor, highBlock!.number - 1)
        // probe around the guess too, so a slightly off block time still brackets the timestamp in one round trip
        const spread = Math.max(acceptableBlockImprecision, Math.round((highBlock!.number - guess) * 0.02))
        guesses = [...new Set([guess - spread, guess, guess + spread].map(b => clamp(b, floor, highBlock!.number - 1)))]
      }

      const blocks = await Promise.all(guesses.map(b => fetchAvailableBlock(b, chain)))
      calls += blocks.length
      blocks.forEach(block => updateBounds(block))
    }

    if (exact && !isPreciseEnough()) {
      if (!lowBlock && highBlock!.number <= floor) throw beforeHistoryError()
      throw new Error(`Could not find the last block at or before ${timestamp} of ${chain}`)
    }
    const block = exact ? lowBlock! : bestBlock!

    if (calls > 2 && ENV_CONSTANTS.GET_BLOCK_STATS)
      debugLog(`chain: ${chain} block: ${block.number} #calls: ${calls} imprecision: ${Number(getImprecision(block) / 60).toFixed(2)} (min) Time Taken: ${Number((Date.now() - time) / 1000).toFixed(2)} (in sec)`)

    if (
      getImprecision(block) > 3600
      && chain !== "bsc" // this check is there because bsc halted the chain for few days
      && !shouldSkipBlockValidation(chain)
    ) {
      if (!lowBlock && highBlock!.number <= floor)
        throw beforeHistoryError()
      throw new Error(
        "Block selected is more than 1 hour away from the requested timestamp"
      );
    }

    return {
      number: block.number,
      block: block.number,
      timestamp: block.timestamp
    };

  } catch (e) {
    throw formError(e)
  }

  function getFloorBlock(head?: TimestampBlock) {
    return getFloorBlockForChain(chain, head)
  }

  function beforeHistoryError() {
    return new Error(`Requested timestamp ${timestamp} (${new Date(timestamp * 1000).toISOString()}) is before the earliest available block ${highBlock!.number} (${new Date(highBlock!.timestamp * 1000).toISOString()}) of ${chain}`)
  }

  function getImprecision(block: TimestampBlock) {
    return Math.abs(block.timestamp - timestamp)
  }

  function isPreciseEnough() {
    // blocks after one that matches the timestamp can share it, so an exact lookup ends only on adjacent bounds
    if (exact) return !!lowBlock && !!highBlock && highBlock.number - lowBlock.number <= 1
    if (bestBlock && getImprecision(bestBlock) <= allowedTimeRange) return true
    return !!lowBlock && !!highBlock && highBlock.number - lowBlock.number <= acceptableBlockImprecision
  }

  function updateBounds(block: TimestampBlock, saveToCache = true) {
    if (saveToCache) addBlockToCache(chain, block)
    if (block.timestamp <= timestamp) {
      if (!lowBlock || block.number > lowBlock.number) lowBlock = block
    } else if (!highBlock || block.number < highBlock.number) {
      // while unbracketed, the slope between consecutive upper bounds is the most local block time we have
      if (highBlock && !lowBlock) {
        const localBlockTime = (highBlock.timestamp - block.timestamp) / (highBlock.number - block.number)
        if (localBlockTime > 0) blockTime = localBlockTime
      }
      highBlock = block
    }
    if (!bestBlock || getImprecision(block) < getImprecision(bestBlock)) bestBlock = block
  }

  function clamp(value: number, min: number, max: number) {
    return Math.min(Math.max(value, min), max)
  }

  function getCachedBounds() {
    return getCachedBoundsForChain(chain, timestamp, exact)
  }
}

export async function getTimestamp(height: number, chain: Chain) {
  const cached = blockTimeCache[chain]?.[height]
  if (cached) return cached.timestamp
  const provider = getExtraProvider(chain);
  const block = await provider.getBlock(height)
  if (block) addBlockToCache(chain, block)
  return block!.timestamp
}

export type Block = {
  timestamp: number
  block: number
  hash?: string
  number: number // for compatibility with old code, both block and number are the same
}

const currentChainBlockCache: {
  [chain: string]: {
    timestamp: number
    promise: any
  };
} = {}
