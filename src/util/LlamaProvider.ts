import { AbstractProvider, AddressLike, Block, BlockTag, FallbackProvider, Filter, FilterByBlockHash, JsonRpcProvider, Log, TransactionRequest } from "ethers";
import providerList from '../providers.json'
import { getArchivalRPCs, getChainId, getChainRPCs, getEnvValue, getWhitelistedRPCs, ENV_CONSTANTS } from './env';
import { debugLog, debugTable } from './debugLog';
import { Chain } from "../types";
import axios from "axios";
import { registerEndpoints, recordMethod } from "./callStats";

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


export class LlamaProvider extends FallbackProvider {
  isCustomLlamaProvider = true
  rpcs: ProviderWithURL[];
  archivalRPCs: ProviderWithURL[];
  _isReady: Promise<void>
  chainName: string
  chainId: number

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
  }

  async _ready() {
    if (process.env["SKIP_RPC_CHECK"] === "true") {
      return
    }
    const outOfSyncLimit = 1000
    const _this = this
    const currentBlocks = {} as Record<string, number>
    await Promise.all(this.rpcs.map(checkRPCWorks))
    if (this.archivalRPCs.length) {
      await Promise.all(this.archivalRPCs.map(checkRPCWorks))
    }

    // we are doing this because I noticed that one of the rpcs can go rouge and return very high block number
    const medianBlockValue = getMedianBlockValue(Object.values(currentBlocks))


    Object.entries(currentBlocks).forEach(([url, block]) => {
      if (medianBlockValue - block > outOfSyncLimit) {
        debugLog(`RPC ${url} is out of sync by ${medianBlockValue - block} blocks`)
        _this.rpcs = _this.rpcs.filter(i => i.url !== url)
        _this.archivalRPCs = _this.archivalRPCs.filter(i => i.url !== url)
      }
    })

    async function checkRPCWorks({ url, provider }: ProviderWithURL) {
      try {
        const block = await httpRPC.getBlockNumber(url)
        currentBlocks[url] = block
      } catch (e) {
        if (ENV_CONSTANTS.LOG_LLAMA_PROVIDER_CALLS)
          debugLog(`${_this.chainName} skipping RPC ${url} is not working, error: ${(e as any).message}`)
        _this._removeProvider(url)
      }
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
    if (!rpcRequestCounter[this.chainName]) rpcRequestCounter[this.chainName] = 0
    rpcRequestCounter[this.chainName]++
    await this._isReady
    let runners = [...this.rpcs]
    if (method === 'getLogs') {
      // archival RPCs first, then the remaining regular RPCs, each URL once
      const seen = new Set<string>()
      runners = [...this.archivalRPCs, ...this.rpcs].filter(i => {
        if (i.url.includes('llamarpc.com') || seen.has(i.url)) return false
        seen.add(i.url)
        return true
      })
    }
    if (!runners.length) throw new Error('No RPCs available for ' + this.chainName)
    let primaryRunner = runners[0]
    let errors = []
    runners = runners.slice(1).sort(() => Math.random() - 0.5) // randomize order of runners
    const isArchivalRequest = ['call', 'getBalance'].includes(method) && params[1] !== 'latest'
    // check if domain name of primaryRunner.url is llama
    const isLlamaRPC = primaryRunner.url.includes('llama')
    let noPlayingAround = getEnvValue('RPC_NO_PLAYING_AROUND') === 'true' || isLlamaRPC || method === 'getLogs' || isArchivalRequest

    if (noPlayingAround) {
      // if primary runner is llama.fi or alchemy, then try it first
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

    // httpRPC.getLogs rewrites params[0].fromBlock/toBlock to hex in place; restore
    // the caller's values before each attempt so a retry never sends 0x0x.. (also
    // fixes the pre-existing error-retry path, which reused the mutated object)
    const isGetLogs = method === 'getLogs'
    const originalFilter = isGetLogs ? { fromBlock: params[0]?.fromBlock, toBlock: params[0]?.toBlock } : null
    // A pruned node can answer eth_getLogs for an old range with [] and no error
    // (spec: pruned history should error, EIP-4444). An empty getLogs result is
    // therefore suspect, not yet a fact: ask the next runner before accepting it.
    // A second empty confirms [] (never throw on empty: zero-log ranges are real),
    // and non-empty from any runner wins. If every remaining runner throws after
    // an empty answer, the empty result still beats a total failure.
    let emptyGetLogsResult: any = undefined
    let sawEmptyGetLogs = false
    for (const runner of runners) {
      try {
        recordMethod(method, this.chainName) // per attempt: call stats count requests, not successes
        if (isGetLogs && params[0]) {
          params[0].fromBlock = originalFilter!.fromBlock
          params[0].toBlock = originalFilter!.toBlock
        }
        const result = await (httpRPC as any)[method](runner.url, params)
        if (!isGetLogs || !Array.isArray(result) || result.length !== 0) return result
        if (sawEmptyGetLogs) return result // second runner confirms the empty range
        sawEmptyGetLogs = true
        emptyGetLogsResult = result
      } catch (e: any) {
        // console.log('failed', runner.url, (e as any).message)
        // rpcPost throws the `error` object of the JSON-RPC response as is, everything else (transport, timeout,
        // malformed body) is an Error instance. Used to tell a contract revert from an rpc failure, see isContractRevert
        errors.push({ host: runner.url, error: (e?.message ?? e), jsonRpcError: !!e && !(e instanceof Error) })
      }
    }
    if (sawEmptyGetLogs) return emptyGetLogsResult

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

function createProvider(name: string, rpcString: string, chainId = 400069, archivalRPCList: string[] = []): AbstractProvider | null {
  chainId = getChainId(name, chainId)
  const networkish = { name, chainId }
  let rpcList = rpcString.split(',')

  if (getEnvValue('HISTORICAL')) {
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
    providers[chainKey] = createProvider(chain, rpcList, (providerList as any)[chain]?.chainId, archivalRPCList) as any
  return providers[chainKey]
}


function toHex(n: number | string) {
  if (typeof n === 'string') return n
  return '0x' + n.toString(16)
}

// A public RPC behind a dead or re-routed domain can answer HTTP 200 with an HTML page, an empty body or a JSON object without `result`
// (seen on mainnet.telos.net/evm). Reading `data.result` off that gave `undefined`, which the caller treated as a successful
// call and handed to the ABI decoder, so the error surfaced as "invalid BytesLike value null" / a multicall failure instead of the
// provider moving on to the next RPC. Anything that is not a JSON-RPC envelope with a `result` is therefore thrown here.
async function rpcPost(rpc: string, method: string, params: any[], timeoutEnvKey: string, defaultTimeout: string): Promise<any> {
  const { data } = await axios.post(rpc, { jsonrpc: '2.0', id: 1, params, method }, {
    timeout: +(getEnvValue(timeoutEnvKey, defaultTimeout) as any)
  })
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new Error(`${method} on ${rpc}: not a JSON-RPC response: ${String(data).slice(0, 120)}`)
  if (data.error) throw data.error
  if (!Object.prototype.hasOwnProperty.call(data, 'result'))
    throw new Error(`${method} on ${rpc}: response has no result field: ${JSON.stringify(data).slice(0, 120)}`)
  return data.result
}

const httpRPC = {
  getBlockNumber: async (rpc: string): Promise<number> => {
    const getData = async () => {
      const result = await rpcPost(rpc, 'eth_blockNumber', [], 'LLAMA_PROVIDER_RPC_GET_BLOCKNUMBER_TIMEOUT', '30000')
      const block = parseInt(result)
      if (isNaN(block)) throw new Error(`eth_blockNumber on ${rpc}: bad result ${JSON.stringify(result)}`)
      return block
    }
    try {
      return await getData()
    } catch (e) {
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
    params[0].fromBlock = toHex(params[0].fromBlock)
    params[0].toBlock = toHex(params[0].toBlock)
    const result = await rpcPost(rpc, 'eth_getLogs', params, 'LLAMA_PROVIDER_RPC_GET_LOGS_TIMEOUT', '30000')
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