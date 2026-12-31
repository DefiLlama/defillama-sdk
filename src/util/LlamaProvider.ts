import { AbstractProvider, AddressLike, Block, BlockTag, FallbackProvider, Filter, FilterByBlockHash, JsonRpcProvider, Log, TransactionRequest } from "ethers";
import providerList from '../providers.json'
import { filterBlacklistedRPCs, getArchivalRPCs, getChainId, getChainRPCs, getEnvValue, getWhitelistedRPCs, ENV_CONSTANTS } from './env';
import { debugLog, debugTable } from './debugLog';
import { Chain } from "../types";
import axios from "axios";
import { registerEndpoints, recordMethod } from "./callStats";
import { CUSTOM_MULTICALL_ADDRESSES, DEPLOYMENT_BLOCK, MULTICALL_V3_ADDRESS } from "../abi/multicall3Config";
import { tronToEvmAddress } from "./common";

const RPC_FAILURE_COOLDOWN_MS = 30_000;
const RPC_RATE_LIMIT_COOLDOWN_MS = 120_000;
const RPC_MAX_COOLDOWN_MS = 300_000;
const HEALTH_CHECK_FAST_QUORUM = 3;
const HEALTH_CHECK_GRACE_MS = 1_500;
const HEALTH_CHECK_SAMPLE_REGULAR = 5;
const HEALTH_CHECK_SAMPLE_ARCHIVAL = 2;
const REVERT_PATTERN = /revert|invalid opcode|invalid jump|stack underflow|stack overflow|bad instruction/i;
const RATE_LIMIT_PATTERN = /\b429\b|rate[- ]?limit|too many requests|throttl|quota|compute units|(?:daily|monthly|request) (?:request )?limit/i
// Keyless public endpoints that chronically return 403/429 in production: push them behind real RPCs
// during startup sampling and ordering (keyed endpoints with a client path suffix keep their configured position).
const DEPRIORITIZED_RPC_PATTERN = /(?:rpc\.thirdweb\.com\/?$|(?:^|\/\/)(?:public\.)?1rpc\.io\/|rpc\.swiftnodes\.io\/|\.api\.onfinality\.io\/public\/?$|\.gateway\.tatum\.io\/?$)/i;

// alchemy sends its rate limit as a JSON-RPC error with code 429
function isRateLimitError(e: any): boolean {
  return e?.response?.status === 429 || e?.code === 429 || RATE_LIMIT_PATTERN.test(String(e?.message ?? e))
}

function getCooldownMs(e: any): number {
  if (!isRateLimitError(e)) return RPC_FAILURE_COOLDOWN_MS
  const retryAfter = Number(e?.response?.headers?.['retry-after'])
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(RPC_MAX_COOLDOWN_MS, Math.max(RPC_FAILURE_COOLDOWN_MS, Math.ceil(retryAfter * 1000)))
  }
  return RPC_RATE_LIMIT_COOLDOWN_MS
}

let buildProviders: any = undefined
if (process.env['TEST_MODE']) {
  buildProviders = require('../../build/providers.json')
}

type ProviderWithURL = {
  url: string;
  provider: AbstractProvider;
}

type ProviderConfigMap = {
  [chain: string]: {
    rpc?: string[],
    chainId?: number,
    explorer?: string,
  }
}

const rpcRequestCounter = {} as Record<string, number>

// Multicall3, at this address on most EVM chains: getBlockNumber() returns block.number of the block an eth_call runs in
const GET_BLOCK_NUMBER = '0x42cbb15c'
const HEAD_TOLERANCE = 10 // blocks the head can move while a probe runs
const HEAD_CACHE_TTL_MS = 60_000 // expire near-head skip so long-lived processes re-probe as the chain advances
const MAX_FAILED_PROBES = 3 // an rpc whose probe failed this many times is no longer judged

type BlockTagCheck = { ignoresTag?: boolean, head?: number, headAt?: number, failures: number, probe?: Promise<boolean> }

function shuffleInPlace<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    const tmp = arr[i]
    arr[i] = arr[j]
    arr[j] = tmp
  }
  return arr
}


export class LlamaProvider extends FallbackProvider {
  isCustomLlamaProvider = true
  rpcs: ProviderWithURL[];
  archivalRPCs: ProviderWithURL[];
  reserveRpcs: ProviderWithURL[] = [];
  reserveArchivalRPCs: ProviderWithURL[] = [];
  _isReady: Promise<void>
  chainName: string
  chainId: number
  blockTagChecks: Record<string, BlockTagCheck> = {} // by rpc url, see _ignoresBlockTag
  rpcCooldownUntil: Record<string, number> = {} // deprioritize recently failing/429'd rpcs when order is randomized
  inflightActions: Map<string, Promise<any>> = new Map() // dedupe identical concurrent read-only rpc calls

  constructor({
    providers, chainId, chainName, archivalRPCs,
  }: { providers: ProviderWithURL[], archivalRPCs: ProviderWithURL[], chainId: number, chainName: string }, fallbackConfig?: any) {
    const networkish = { name: chainName, chainId };
    super(providers.map(i => i.provider), networkish, fallbackConfig);
    this.rpcs = providers;
    this.archivalRPCs = archivalRPCs;
    this.chainName = chainName
    this.chainId = chainId
    this._isReady = this._ready()
  }

  getNetwork(): any {
    return { chainId: this.chainId, name: this.chainName }
  }

  _removeProvider(rpc: string) {
    this.rpcs = this.rpcs.filter(i => i.url !== rpc)
    this.archivalRPCs = this.archivalRPCs.filter(i => i.url !== rpc)
    this.reserveRpcs = this.reserveRpcs.filter(i => i.url !== rpc)
    this.reserveArchivalRPCs = this.reserveArchivalRPCs.filter(i => i.url !== rpc)
  }

  async _ready() {
    if (process.env["SKIP_RPC_CHECK"] === "true") {
      return
    }
    const outOfSyncLimit = 1000
    const _this = this
    const currentBlocks = {} as Record<string, number>

    // On chains with 10-25 public RPCs, pinging every single endpoint on every worker/Lambda cold start
    // burns millions of eth_blockNumber calls/day. Sample primary + up to 3 regular (preferring non-thirdweb)
    // and up to 2 archival RPCs; keep the rest in reserve as fallback if sampled RPCs fail.
    const explicitOrder = getEnvValue('RPC_NO_PLAYING_AROUND') === 'true'
    const sampleList = (list: ProviderWithURL[], limit: number): { sampled: ProviderWithURL[], reserve: ProviderWithURL[] } => {
      if (list.length <= limit) return { sampled: [...list], reserve: [] }
      const primary = list[0]
      const rest = list.slice(1)
      if (!explicitOrder) {
        const nonDep = shuffleInPlace(rest.filter(p => !DEPRIORITIZED_RPC_PATTERN.test(p.url)))
        const dep = shuffleInPlace(rest.filter(p => DEPRIORITIZED_RPC_PATTERN.test(p.url)))
        const ordered = nonDep.concat(dep)
        return { sampled: [primary, ...ordered.slice(0, limit - 1)], reserve: ordered.slice(limit - 1) }
      }
      return { sampled: list.slice(0, limit), reserve: list.slice(limit) }
    }

    const regSplit = sampleList(this.rpcs, HEALTH_CHECK_SAMPLE_REGULAR)
    const archSplit = sampleList(this.archivalRPCs, HEALTH_CHECK_SAMPLE_ARCHIVAL)
    const configuredRPCs = [...this.rpcs]
    this.rpcs = regSplit.sampled
    this.reserveRpcs = regSplit.reserve
    this.archivalRPCs = archSplit.sampled
    this.reserveArchivalRPCs = archSplit.reserve

    const seenUrls = new Set<string>()
    const toCheck: ProviderWithURL[] = []
    for (const p of [...this.rpcs, ...this.archivalRPCs]) {
      if (seenUrls.has(p.url)) continue
      seenUrls.add(p.url)
      toCheck.push(p)
    }
    const primaryRegularUrl = this.rpcs[0]?.url
    const primaryArchivalUrl = this.archivalRPCs[0]?.url
    const regularOrder = new Map<string, number>(this.rpcs.map((p, idx) => [p.url, idx]))
    const archivalOrder = new Map<string, number>(this.archivalRPCs.map((p, idx) => [p.url, idx]))
    const byUrl = new Map<string, ProviderWithURL>(toCheck.map(p => [p.url, p]))
    const pendingUrls = new Set<string>(toCheck.map(p => p.url))
    const quorumTarget = Math.min(HEALTH_CHECK_FAST_QUORUM, toCheck.length)
    let readyResolved = false
    let regularAnswered = 0
    let medianBlockValue: number | undefined
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    let resolveEarly!: () => void
    const earlyReady = new Promise<void>(resolve => { resolveEarly = resolve })

    const insertInOrder = (list: ProviderWithURL[], entry: ProviderWithURL, orderMap: Map<string, number>) => {
      if (list.some(p => p.url === entry.url)) return
      const targetOrder = orderMap.get(entry.url) ?? Number.MAX_SAFE_INTEGER
      const insertAt = list.findIndex(p => (orderMap.get(p.url) ?? Number.MAX_SAFE_INTEGER) > targetOrder)
      if (insertAt === -1) list.push(entry)
      else list.splice(insertAt, 0, entry)
    }

    const maybeTriggerGrace = () => {
      if (readyResolved || graceTimer || Object.keys(currentBlocks).length < quorumTarget || pendingUrls.size === 0) return
      // Never exit early before at least one regular RPC has answered, or this.rpcs would be emptied and fall back to unchecked reserves.
      if (regularOrder.size > 0 && regularAnswered === 0) return
      graceTimer = setTimeout(() => {
        graceTimer = undefined
        if (!readyResolved) resolveEarly()
      }, HEALTH_CHECK_GRACE_MS)
      if (typeof (graceTimer as any).unref === 'function') (graceTimer as any).unref()
    }

    const allDone = Promise.all(toCheck.map(checkRPCWorks)).then(() => {
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = undefined }
      resolveEarly()
    })

    await Promise.race([allDone, earlyReady])
    readyResolved = true
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = undefined }

    // Exclude stragglers still pending on an early quorum exit; they are re-added in original order below if they finish in sync.
    if (pendingUrls.size > 0) {
      this.rpcs = this.rpcs.filter(p => !pendingUrls.has(p.url))
      this.archivalRPCs = this.archivalRPCs.filter(p => !pendingUrls.has(p.url))
    }

    // The check runs once and its result is kept for as long as the provider lives. When every regular rpc missed it (a short
    // outage, a rate limit, or a slow answer against the 8s health check timeout), each call on the chain failed with
    // "No RPCs available" for the rest of the run, although the same rpcs answered moments later: chains with one or two public
    // rpcs (bitkub, dexalot) lost 10-50% of their hourly runs this way. Restore the full configured list (keeping primary first)
    // instead of discarding the sampled set.
    if (!this.rpcs.length) {
      this.rpcs = configuredRPCs
      this.reserveRpcs = []
    }

    // we are doing this because I noticed that one of the rpcs can go rouge and return very high block number
    const blockValues = Object.values(currentBlocks)
    if (!blockValues.length) return
    medianBlockValue = getMedianBlockValue(blockValues)
    const now = Date.now()

    Object.entries(currentBlocks).forEach(([url, block]) => {
      if (medianBlockValue! - block > outOfSyncLimit) {
        debugLog(`RPC ${url} is out of sync by ${medianBlockValue! - block} blocks`)
        _this._removeProvider(url)
      } else {
        // seed head height so _ignoresBlockTag can skip an extra eth_blockNumber call
        const check = _this.blockTagChecks[url] ??= { failures: 0 }
        check.head = block
        check.headAt = now
      }
    })

    async function checkRPCWorks({ url }: ProviderWithURL) {
      const retries = (toCheck.length <= 2 || url === primaryRegularUrl || url === primaryArchivalUrl) ? 1 : 0
      try {
        const block = await httpRPC.getBlockNumber(url, { retries, timeoutEnvKey: 'LLAMA_PROVIDER_RPC_HEALTH_CHECK_TIMEOUT', defaultTimeout: '8000' })
        pendingUrls.delete(url)
        currentBlocks[url] = block
        if (regularOrder.has(url)) regularAnswered++
        if (readyResolved) {
          // Straggler finished after early quorum: only admit if in sync with the established median,
          // restoring its original slot so the primary RPC stays at index 0.
          if (medianBlockValue !== undefined && medianBlockValue - block > outOfSyncLimit) {
            debugLog(`RPC ${url} is out of sync by ${medianBlockValue - block} blocks`)
            return
          }
          const entry = byUrl.get(url)
          if (entry) {
            if (regularOrder.has(url)) insertInOrder(_this.rpcs, entry, regularOrder)
            if (archivalOrder.has(url)) insertInOrder(_this.archivalRPCs, entry, archivalOrder)
          }
          const check = _this.blockTagChecks[url] ??= { failures: 0 }
          check.head = block
          check.headAt = Date.now()
          return
        }
        maybeTriggerGrace()
      } catch (e) {
        pendingUrls.delete(url)
        if (ENV_CONSTANTS.LOG_LLAMA_PROVIDER_CALLS)
          debugLog(`${_this.chainName} skipping RPC ${url} is not working, error: ${(e as any).message}`)
        _this._removeProvider(url)
      }
    }
  }

  // Some public rpcs run eth_call at the latest block whatever block they are asked for, and answer without an error
  // (https://github.com/DefiLlama/defillama-sdk/issues/306). The first time an rpc would serve a historical call or getBalance,
  // it is asked for Multicall3.getBlockNumber() at that block: a node that keeps history returns the block (the next one on chains
  // that run eth_call in the next block's context), one that ignores the tag returns its head.
  // Returns true when the rpc should be tried after the others for this read: it ignores the tag, or its probe just failed.
  async _ignoresBlockTag(url: string, block: number): Promise<boolean> {
    const check = this.blockTagChecks[url] ??= { failures: 0 }
    while (check.probe) { // concurrent reads on one rpc share its probe
      const tryLast = await check.probe
      if (tryLast && check.ignoresTag === undefined) return true // the probe failed: tried last for this read as well
    }
    if (check.ignoresTag !== undefined) return check.ignoresTag
    if (check.failures >= MAX_FAILED_PROBES) return false
    // a block this close to the last head seen cannot be told apart from it, and an rpc at its head answers it the same way
    if (
      check.head !== undefined
      && check.headAt !== undefined
      && Date.now() - check.headAt < HEAD_CACHE_TTL_MS
      && block >= check.head - HEAD_TOLERANCE
    ) return false
    const probe = check.probe = probeBlockTag(url, block, check, this.chainName)
    try {
      return await probe
    } finally {
      if (check.probe === probe) check.probe = undefined
    }
  }

  async call(_tx: TransactionRequest): Promise<string> {
    return this._performAction('call', [{ to: _tx.to, data: _tx.data }, _tx.blockTag ?? 'latest'])
  }

  async getBalance(address: AddressLike, blockTag: BlockTag = 'latest'): Promise<bigint> {
    return this._performAction('getBalance', [address, blockTag])
  }

  async getBlock(block: BlockTag, prefetchTxs?: boolean | undefined): Promise<Block | null> {
    return this._performAction('getBlock', [block, false])
  }

  async getLogs(_filter: Filter | FilterByBlockHash): Promise<Log[]> {
    return this._performAction('getLogs', [_filter], 7)
  }

  async getTransaction(_hash: string): Promise<any> {
    return this._performAction('getTransaction', [_hash])
  }

  async getTransactionReceipt(_hash: string): Promise<any> {
    return this._performAction('getTransactionReceipt', [_hash])
  }

  async _performAction(method: string, params: any, attempts = 7): Promise<any> {
    const canDedupe = method === 'call' || method === 'getBlock' || method === 'getBalance'
    if (canDedupe) {
      let inflightKey: string | undefined
      try {
        inflightKey = `${method}:${JSON.stringify(params, (_k, v) => typeof v === 'bigint' ? v.toString() : v)}`
      } catch {
        return this._performActionUncached(method, params, attempts)
      }
      const existing = this.inflightActions.get(inflightKey)
      if (existing) {
        const res = await existing
        return method === 'getBlock' && res && typeof res === 'object' ? { ...res } : res
      }
      const pending = this._performActionUncached(method, params, attempts)
        .finally(() => {
          if (this.inflightActions.get(inflightKey!) === pending) this.inflightActions.delete(inflightKey!)
        })
      this.inflightActions.set(inflightKey, pending)
      const res = await pending
      return method === 'getBlock' && res && typeof res === 'object' ? { ...res } : res
    }
    return this._performActionUncached(method, params, attempts)
  }

  async _performActionUncached(method: string, params: any, attempts = 7): Promise<any> {
    if (!rpcRequestCounter[this.chainName]) rpcRequestCounter[this.chainName] = 0
    rpcRequestCounter[this.chainName]++
    await this._isReady
    let verifiedRunners = [...this.rpcs]
    const explicitOrder = getEnvValue('RPC_NO_PLAYING_AROUND') === 'true'
    const spreadLoad = (list: ProviderWithURL[]) => explicitOrder ? list : shuffleInPlace(list)
    const isCooling = (r: ProviderWithURL) => !explicitOrder && (this.rpcCooldownUntil[r.url] ?? 0) > Date.now()
    let reserveTail: ProviderWithURL[] = []
    let archivalTail: ProviderWithURL[] = []
    if (method === 'getLogs') {
      // Old logs are often only on archival RPCs, so even unchecked archival ones go before the regular RPCs.
      const seen = new Set<string>()
      const addUnique = (src: ProviderWithURL[], dst: ProviderWithURL[]) => {
        for (const i of src) {
          if (i.url.includes('llamarpc.com') || seen.has(i.url)) continue
          seen.add(i.url)
          dst.push(i)
        }
      }
      const archival: ProviderWithURL[] = []
      const regular: ProviderWithURL[] = []
      const reserveArchival: ProviderWithURL[] = []
      addUnique(this.archivalRPCs, archival)
      addUnique(this.reserveArchivalRPCs, reserveArchival)
      addUnique(this.rpcs, regular)
      addUnique(this.reserveRpcs, reserveTail)
      // the first slot ignores cooldowns, so an unchecked RPC only gets it while it is not failing
      const readyReserve = reserveArchival.findIndex(r => !isCooling(r))
      const primary = archival.shift() ?? reserveArchival.splice(readyReserve, readyReserve === -1 ? 0 : 1)[0] ?? regular.shift() ?? reserveArchival.shift()
      verifiedRunners = primary ? [primary, ...regular] : []
      archivalTail = spreadLoad(archival).concat(spreadLoad(reserveArchival))
    } else if (this.reserveRpcs.length) {
      // Never mix unchecked reserve RPCs into normal healthy shuffling; keep them strictly as last-resort failover.
      const seen = new Set(verifiedRunners.map(r => r.url))
      for (const r of this.reserveRpcs) {
        if (!seen.has(r.url)) {
          seen.add(r.url)
          reserveTail.push(r)
        }
      }
    }
    if (!verifiedRunners.length && reserveTail.length) {
      verifiedRunners = reserveTail
      reserveTail = []
    }
    if (!verifiedRunners.length) throw new Error('No RPCs available for ' + this.chainName)
    let primaryRunner = verifiedRunners[0]
    let errors = []
    const isArchivalRequest = ['call', 'getBalance'].includes(method) && params[1] !== 'latest'
    const isLlamaRPC = primaryRunner.url.includes('llama')
    let noPlayingAround = explicitOrder || isLlamaRPC || method === 'getLogs' || isArchivalRequest

    const tail = archivalTail.concat(spreadLoad(verifiedRunners.slice(1)))
    let healthyTailCount = tail.length
    let runners: ProviderWithURL[]
    if (!explicitOrder && tail.length > 0) {
      const healthy: ProviderWithURL[] = []
      const deprioritized: ProviderWithURL[] = []
      const cooling: ProviderWithURL[] = []
      for (const r of tail) {
        if (isCooling(r)) cooling.push(r)
        else if (DEPRIORITIZED_RPC_PATTERN.test(r.url)) deprioritized.push(r)
        else healthy.push(r)
      }
      healthyTailCount = healthy.length
      runners = healthy.concat(deprioritized, cooling)
    } else {
      runners = tail
    }
    // Append unchecked reserves strictly after verified RPCs (and never counted in healthyTailCount).
    if (reserveTail.length) {
      runners = runners.concat(spreadLoad(reserveTail))
    }

    const primaryDeprioritized = !explicitOrder && DEPRIORITIZED_RPC_PATTERN.test(primaryRunner.url)
    if (primaryDeprioritized && healthyTailCount > 0) {
      // Keep rate-limited public thirdweb endpoints behind healthy RPCs even when listed first.
      runners.splice(healthyTailCount, 0, primaryRunner)
    } else if (noPlayingAround || healthyTailCount === 0) {
      // if primary runner is llama.fi or alchemy, try it first. Same when no healthy verified rpc is left to go ahead of it:
      // what follows is deprioritized, cooling down or an unchecked reserve, and none of those may be tried before the primary
      runners.unshift(primaryRunner)
    } else {
      // add it as second runner
      runners.splice(1, 0, primaryRunner);
    }

    runners = runners.slice(0, attempts)

    // print stats every 5 minutes
    let currentTimeMS = Date.now()
    if (currentTimeMS - lastPrintTimeMS > 1000 * 60 * 5) {
      lastPrintTimeMS = currentTimeMS
      printRPCCallStats()
    }

    // if (this.chainName === 'rsk' && method === 'getLogs') {
    //   const hostString = getEnvValue('RSK_ARCHIVAL_RPC')
    //   if (!hostString) 
    //     throw new Error('RSK public nodes dont support getLogs. need to set RSK_ARCHIVAL_RPC');
    //   (runners as any) = hostString.split(',').map(host => ({ url: host  }))
    // }

    // historical call / getBalance: rpcs that run it at the latest block are tried after the others, see _ignoresBlockTag
    const historicalBlock = isArchivalRequest ? blockTagNumber(params[1]) : undefined
    const triedLast = new Set<string>()
    let revertCount = 0

    for (let i = 0; i < runners.length; i++) {
      const runner = runners[i]
      if (historicalBlock !== undefined && !triedLast.has(runner.url) && await this._ignoresBlockTag(runner.url, historicalBlock)) {
        triedLast.add(runner.url)
        runners.push(runner) // still tried, so a read that got an answer before still gets one
        continue
      }
      try {
        recordMethod(method, this.chainName) // per attempt: call stats count requests, not successes
        const result = await (httpRPC as any)[method](runner.url, [...params])
        if (this.rpcCooldownUntil[runner.url]) delete this.rpcCooldownUntil[runner.url]
        return result
      } catch (e: any) {
        // rpcPost throws the `error` object of the JSON-RPC response as is, everything else (transport, timeout,
        // malformed body) is an Error instance. Used to tell a contract revert from an rpc failure, see isContractRevert
        const jsonRpcError = !!e && !(e instanceof Error)
        const isRevert = jsonRpcError && REVERT_PATTERN.test(String(e?.message ?? e))
        // a contract can revert with "rate limit exceeded" too, that says nothing about the rpc
        const rateLimited = !isRevert && isRateLimitError(e)
        errors.push({ host: runner.url, error: (e?.message ?? e), jsonRpcError, ...(rateLimited && { rateLimited }), ...getErrorDetail(e, jsonRpcError) })
        // Require two independent RPCs to confirm an EVM revert before failing fast: a single lagging/broken node can revert on valid state
        if (method === 'call' && isRevert) {
          if (++revertCount >= 2) break
        }
        if (!jsonRpcError || rateLimited) {
          this.rpcCooldownUntil[runner.url] = Date.now() + getCooldownMs(e)
        }
      }
    }

    throw { llamaRPCError: true, errors, method, }
  }

}

export function getEVMProvidersConfigMap(): ProviderConfigMap {
  return buildProviders ?? providerList
}

let evmChainSet : Set<string> | null = null

export function getEVMChainSet(): Set<string> {
  if (!evmChainSet) {
    const pList = getEVMProvidersConfigMap()
    evmChainSet = new Set(Object.keys(pList))
  }
  return evmChainSet
}

export function isEvmChain(chain: string): boolean {
  const pList = getEVMProvidersConfigMap()
  if (pList[chain]) return true

  // check if we have RPC config for this chain via env variable
  // let rpcList: (string | undefined) = getChainRPCs(chain, undefined)  // skip this check as it can be true for non-evm chains like solana as well

  return false
}

function createProvider(name: string, rpcString: string, chainId = 400069, archivalRPCList: string[] = [], rpcKey = name): AbstractProvider | null {
  chainId = getChainId(name, chainId)
  const networkish = { name, chainId }
  let rpcList = filterBlacklistedRPCs(rpcString.split(',').map(u => u.trim()).filter(Boolean), rpcKey)
  archivalRPCList = filterBlacklistedRPCs(archivalRPCList.map(u => u.trim()).filter(Boolean), rpcKey)

  if (getEnvValue('HISTORICAL') && rpcList.length) {
    if (chainId === 1) {
      debugLog("RPC providers set to historical, only the first RPC provider will be used")
    }
    // return getProviderObject(rpcList[0], name)
    rpcList = [rpcList[0]]
  }
  registerEndpoints(name, [...rpcList, ...archivalRPCList]) // so http level call stats are attributed to this chain
  try {
    const fallbackConfig = { cacheTimeout: 5 * 1000, quorum: 1, eventQuorum: 1, }
    const getProviderWithURL = (url: string) => ({ url, provider: getProviderObject(url, name) })
    const providers = rpcList.map(getProviderWithURL)
    const archivalRPCs = archivalRPCList.map(getProviderWithURL)
    return new LlamaProvider({ providers, archivalRPCs, chainId, chainName: name, }, fallbackConfig)
    // return new FallbackProvider(providers, networkish, fallbackConfig)
  } catch (e) {
    // debugLog(`Error creating provider for ${name} with RPCs: ${rpcList.join(', ')}`)
    // we dont throw errors for chains not present in providers.json, these can be non-evm chains like solana
    if ((providerList as any)[name])
      throw e
    return null
  }

  function getProviderObject(url: string, chain: string): AbstractProvider {
    const jsonRpcApiProviderOptions = { staticNetwork: true, batchMaxCount: 1, }
    if (url.startsWith('wss://')) {
      return null as any; // websocket provider is not supported
      // return new WebSocketProvider(url, networkish, jsonRpcApiProviderOptions)
    }
    return new JsonRpcProvider(url, networkish, jsonRpcApiProviderOptions)
  }
}

export const providers = {} as {
  [chain: string]: AbstractProvider;
};

export function setProvider(
  chain: Chain,
  provider: AbstractProvider
) {
  providers[chain] = provider
}

export function getProvider(chain: Chain = "ethereum", _getArchivalNode = false): AbstractProvider {
  const rpcKey = chain === 'tron' ? 'tron_evm' : chain
  let chainKey = chain
  if (getEnvValue('HISTORICAL')) chainKey = chain + '_historical'
  if (providers[chainKey]) return providers[chainKey]
  const pList: any = getEVMProvidersConfigMap()

  // use RPC from env variable if set else use RPC from providers.json
  let rpcList: (string | undefined) = getChainRPCs(rpcKey, pList[chain]?.rpc)
  let archivalRPCList: (string[] | undefined) = getArchivalRPCs(rpcKey)
  let whitelistedRPCList: (string[] | undefined) = getWhitelistedRPCs(rpcKey)

  if (whitelistedRPCList?.length) {
    rpcList = [...whitelistedRPCList].join(',')
    archivalRPCList = whitelistedRPCList
  }
  if (!rpcList) {
    // @ts-ignore (throwing error here would alter function behavior and have side effects)
    return null
  }
  if (!providers[chainKey])
    providers[chainKey] = createProvider(chain, rpcList, (providerList as any)[chain]?.chainId, archivalRPCList, rpcKey) as any
  return providers[chainKey]
}


// the block number of a call / getBalance block tag; undefined for latest, pending, safe, finalized and earliest
function blockTagNumber(blockTag: any): number | undefined {
  if (typeof blockTag === 'number' || typeof blockTag === 'bigint') return Number(blockTag)
  if (typeof blockTag === 'string' && /^0x[0-9a-f]{1,16}$/i.test(blockTag)) return parseInt(blockTag, 16)
  return undefined
}

function getMulticallProbeAddress(chainName: string, block: number): string | null {
  const fromEnv = getEnvValue(`${chainName}_RPC_MULTICALL_V3`)
  if (fromEnv) return fromEnv.startsWith('0x') ? fromEnv : tronToEvmAddress(fromEnv)
  const deployBlock = DEPLOYMENT_BLOCK[chainName]
  if (deployBlock !== undefined && block <= deployBlock) return null
  const addr = CUSTOM_MULTICALL_ADDRESSES[chainName] ?? MULTICALL_V3_ADDRESS
  return addr.startsWith('0x') ? addr : tronToEvmAddress(addr)
}

// One probe of `url` at `block`, recorded in `check`. Returns whether the rpc should be tried after the others for the read that asked.
async function probeBlockTag(url: string, block: number, check: BlockTagCheck, chainName: string): Promise<boolean> {
  try {
    const multicall = getMulticallProbeAddress(chainName, block)
    if (!multicall) return false // Multicall3 not yet deployed at this block, nothing to judge by
    const result = await httpRPC.call(url, [{ to: multicall, data: GET_BLOCK_NUMBER }, block])
    if (result === '0x') return check.ignoresTag = false // no Multicall3 at that block, nothing to judge by
    const ranAt = Number(BigInt(result))
    if (ranAt === block || ranAt === block + 1) {
      // A tag-ignoring node also returns block or block+1 when the requested block is at head / head-1;
      // only cache ignoresTag = false once we confirm block is well behind head.
      let head = (check.head !== undefined && check.head - block > HEAD_TOLERANCE) ? check.head : undefined
      if (head === undefined) {
        head = await httpRPC.getBlockNumber(url)
        check.head = head
        check.headAt = Date.now()
      }
      if (head - block <= HEAD_TOLERANCE) return false
      return check.ignoresTag = false
    }
    const head = await httpRPC.getBlockNumber(url)
    if (head - block <= HEAD_TOLERANCE) {
      check.head = head
      check.headAt = Date.now()
      return false
    }
    // a number far from the head as well, like the parent chain block that block.number gives on Arbitrum-family chains, says nothing
    check.ignoresTag = Math.abs(head - ranAt) <= HEAD_TOLERANCE
    if (check.ignoresTag) debugLog(`${chainName}: ${url} runs historical calls at its latest block, it is tried after the other rpcs`)
    return check.ignoresTag
  } catch (e) {
    // pruned, rate limited or down: tried after the others for this read, probed again on the next one
    check.failures++
    return true
  }
}

function toHex(n: number | string) {
  if (typeof n === 'string') return n
  return '0x' + n.toString(16)
}

const RPC_HARD_DEADLINE_GRACE_MS = 10_000

// Some rpcs put the actual reason of a JSON-RPC error in `data` and leave `message` generic, which logs.range.ts needs to see:
// tenderly gateways: { message: "invalid params", data: "Block range too large: maximum 9000 blocks without an access key ..." }
// erpc: { message: "getLogs request exceeded max allowed range", data: { details: { maxAllowedRange: 30000 } } }
// Revert data of an eth_call (a hex string) is not a reason and is left out.
function getErrorDetail(e: any, jsonRpcError: boolean): { data?: any } {
  const rawData = jsonRpcError ? e?.data : e?.response?.data?.error?.data
  if (rawData === undefined || rawData === null) return {}
  if (typeof rawData === 'object') return { data: rawData }
  if (typeof rawData === 'string' && !/^0x[0-9a-f]*$/i.test(rawData)) return { data: rawData.slice(0, 300) }
  return {}
}

// the reason an rpc gave in the body of a non-2xx answer: a JSON-RPC envelope ({ error: { message } }), bare { message }, or plain text
export function getHttpErrorReason(body: any): string | undefined {
  if (typeof body === 'string') {
    const trimmed = body.trim()
    if (!trimmed || trimmed.startsWith('<')) return undefined
    return trimmed.replace(/\s+/g, ' ').slice(0, 300)
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined
  const reason = typeof body.error === 'string' ? body.error : (body.error?.message ?? body.message)
  if (typeof reason !== 'string' || !reason.trim()) return undefined
  return reason.trim().replace(/\s+/g, ' ').slice(0, 300)
}

// A public RPC behind a dead or re-routed domain can answer HTTP 200 with an HTML page, an empty body or a JSON object without `result`
// (seen on mainnet.telos.net/evm). Reading `data.result` off that gave `undefined`, which the caller treated as a successful
// call and handed to the ABI decoder, so the error surfaced as "invalid BytesLike value null" / a multicall failure instead of the
// provider moving on to the next RPC. Anything that is not a JSON-RPC envelope with a `result` is therefore thrown here.
//
// Many RPCs state the reason for a refusal in the body of a 4xx/429 answer (drpc: 400 "ranges over 100 blocks are not supported on
// free plan", sentio: 429 "public eth_getLogs is limited to 100 blocks", pharos: 400 "The block range is too large ..."). axios drops
// the body and reports only "Request failed with status code 400", so getLogs could not tell a too-wide range from a dead host.
// The reason is appended to that message; it stays an Error instance, so it is still handled as an rpc failure and never as a revert.
async function rpcPost(rpc: string, method: string, params: any[], timeoutEnvKey: string, defaultTimeout: string): Promise<any> {
  let data: any
  const timeout = +(getEnvValue(timeoutEnvKey, defaultTimeout) as any)
  // axios `timeout` only fires on an idle socket. An rpc that keeps the connection busy without ever completing the answer
  // (seen on evm-rpc.archive.nibiru.fi under load: one eth_getLogs still pending after 15 minutes) held the whole run until
  // the runner killed it, so the request also gets a hard deadline.
  const deadline = timeout > 0 ? AbortSignal.timeout(timeout + RPC_HARD_DEADLINE_GRACE_MS) : undefined
  try {
    ({ data } = await axios.post(rpc, { jsonrpc: '2.0', id: 1, params, method }, { timeout, signal: deadline }))
  } catch (e: any) {
    if (deadline?.aborted && e instanceof Error) e.message = `timeout of ${timeout + RPC_HARD_DEADLINE_GRACE_MS}ms exceeded (hard deadline)`
    const reason = getHttpErrorReason(e?.response?.data)
    if (reason && e instanceof Error && !e.message.includes(reason)) e.message = `${e.message}: ${reason}`
    throw e
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new Error(`${method} on ${rpc}: not a JSON-RPC response: ${String(data).slice(0, 120)}`)
  if (data.error) throw data.error
  if (!Object.prototype.hasOwnProperty.call(data, 'result'))
    throw new Error(`${method} on ${rpc}: response has no result field: ${JSON.stringify(data).slice(0, 120)}`)
  return data.result
}

const httpRPC = {
  getBlockNumber: async (rpc: string, { retries = 1, timeoutEnvKey = 'LLAMA_PROVIDER_RPC_GET_BLOCKNUMBER_TIMEOUT', defaultTimeout = '30000' }: { retries?: number, timeoutEnvKey?: string, defaultTimeout?: string } = {}): Promise<number> => {
    const getData = async () => {
      const result = await rpcPost(rpc, 'eth_blockNumber', [], timeoutEnvKey, defaultTimeout)
      const block = parseInt(result)
      if (isNaN(block)) throw new Error(`eth_blockNumber on ${rpc}: bad result ${JSON.stringify(result)}`)
      return block
    }
    try {
      return await getData()
    } catch (e) {
      if (retries <= 0) throw e
      // try again
      return await getData()
    }
  },
  getBlock: async (rpc: string, params: any): Promise<any> => {
    params[0] = toHex(params[0])
    const result = await rpcPost(rpc, 'eth_getBlockByNumber', params, 'LLAMA_PROVIDER_RPC_GET_BLOCK_TIMEOUT', '60000')
    if (!result) throw new Error(`block ${params[0]} not found`) // pruned or not yet synced, let callers recognise it
    result.number = parseInt(result.number)
    result.timestamp = parseInt(result.timestamp)
    return result;
  },
  getBalance: async (rpc: string, params: any): Promise<any> => {
    params[1] = toHex(params[1])
    const result = await rpcPost(rpc, 'eth_getBalance', params, 'LLAMA_PROVIDER_RPC_GET_BALANCE_TIMEOUT', '30000')
    return BigInt(result).toString();
  },
  call: async (rpc: string, params: any): Promise<any> => {
    params[1] = toHex(params[1])
    const result = await rpcPost(rpc, 'eth_call', params, 'LLAMA_PROVIDER_RPC_CALL_TIMEOUT', '30000')
    // eth_call always returns hex data (`0x` when the target has no code); a null here is a broken node, not an empty return
    if (typeof result !== 'string') throw new Error(`eth_call on ${rpc}: bad result ${JSON.stringify(result)}`)
    return result;
  },
  getLogs: async (rpc: string, params: any): Promise<any> => {
    const filter = params[0] ? {
      ...params[0],
      ...(params[0].fromBlock !== undefined ? { fromBlock: toHex(params[0].fromBlock) } : {}),
      ...(params[0].toBlock !== undefined ? { toBlock: toHex(params[0].toBlock) } : {}),
    } : params[0]
    const result = await rpcPost(rpc, 'eth_getLogs', [filter, ...params.slice(1)], 'LLAMA_PROVIDER_RPC_GET_LOGS_TIMEOUT', '30000')
    if (!Array.isArray(result)) throw new Error(`eth_getLogs on ${rpc}: bad result ${JSON.stringify(result)}`)
    result.forEach((i: any) => {
      i.blockNumber = parseInt(i.blockNumber)
      i.transactionIndex = parseInt(i.transactionIndex)
      i.logIndex = parseInt(i.logIndex)
      i.index = i.logIndex
    })
    return result;
  },
  getTransaction: async (rpc: string, params: any): Promise<any> => {
    const result = await rpcPost(rpc, 'eth_getTransactionByHash', params, 'LLAMA_PROVIDER_RPC_GET_TRANSACTION_TIMEOUT', '180000')
    if (!result) return null
    result.blockNumber = parseInt(result.blockNumber)
    result.transactionIndex = parseInt(result.transactionIndex)
    result.data = result.input
    return result;
  },
  getTransactionReceipt: async (rpc: string, params: any): Promise<any> => {
    const result = await rpcPost(rpc, 'eth_getTransactionReceipt', params, 'LLAMA_PROVIDER_RPC_GET_TXN_RECEIPT_TIMEOUT', '180000')
    if (!result) return null
    result.blockNumber = parseInt(result.blockNumber)
    result.transactionIndex = parseInt(result.transactionIndex)
    return result;
  }
}

function getMedianBlockValue(blocks: number[]) {
  blocks.sort((a, b) => a - b)
  const mid = Math.floor(blocks.length / 2)
  return blocks.length % 2 !== 0 ? blocks[mid] : (blocks[mid - 1] + blocks[mid]) / 2
}

let lastPrintTimeMS = Date.now()

function printRPCCallStats() {
  const entries = Object.entries(rpcRequestCounter).map(([chain, count]) => ({ chain, count })).filter(i => i.count > 50)
  if (entries.length > 7) {
    debugLog('RPC request count per chain (only over 100)')
    debugTable(entries)
  }
}

process.on('exit', printRPCCallStats)