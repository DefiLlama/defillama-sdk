import { ethers } from "ethers";
import { Chain, getProvider } from "../general";
import convertResults from "./convertResults";
import makeMultiCallV2 from './multicall'
import { isContractRevert, isRpcPoolFailure } from "./rpcCall";
import { isMulticallV3Supported, getMulticallAddress } from "./multicall3Config";
import { formError, tronToEvmAddress } from "../util/common";
import { getDefaultChunkSize } from "../util/env";

export { isMulticallV3Supported, getMulticallAddress }

const LOWER_EVM_ADDRESS_RE = /^0x[0-9a-f]{40}$/
const TRY_AGGREGATE_ABI = 'function tryAggregate(bool requireSuccess, tuple(address target, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)'
const TRY_AGGREGATE_INTERFACE = new ethers.Interface([TRY_AGGREGATE_ABI])
const TRY_AGGREGATE_FN = TRY_AGGREGATE_INTERFACE.fragments[0] as ethers.FunctionFragment
const CALL_REVERTED_ERROR = new Error('Call reverted')
const BAD_ENCODING_ERROR = new Error('Bad encoding')

type CoalesceEntry = {
  encodedCalls: [string, string][]
  resolve: (values: any[]) => void
  reject: (err: any) => void
  executeSolo: () => Promise<any[]>
}

type CoalesceBucket = {
  entries: CoalesceEntry[]
  totalCalls: number
  scheduled: boolean
  flushed: boolean
  timer?: ReturnType<typeof setTimeout>
  chain: Chain
  resolvedBlock: number | string | undefined
  multicallAddress: string
  provider: any
  maxChunkSize: number
}

const coalesceBucketsByProvider = new WeakMap<object, Map<string, CoalesceBucket>>()

function getCoalesceWaitMs(): number {
  const raw = Number(process.env.MULTICALL_COALESCING_MS ?? 0)
  return Number.isFinite(raw) && raw > 0 ? Math.min(raw, 50) : 0
}

function flushCoalesceBucket(providerBuckets: Map<string, CoalesceBucket>, bucketKey: string, bucket: CoalesceBucket) {
  if (bucket.flushed) return
  bucket.flushed = true
  if (bucket.timer) { clearTimeout(bucket.timer); bucket.timer = undefined }
  if (providerBuckets.get(bucketKey) === bucket) providerBuckets.delete(bucketKey)
  const entries = bucket.entries.splice(0)
  bucket.totalCalls = 0
  const { chain, resolvedBlock, multicallAddress, provider } = bucket
  if (!entries.length) return

  if (entries.length === 1) {
    const solo = entries[0]
    solo.executeSolo().then(solo.resolve, solo.reject)
    return
  }

  const mergedCalls: [string, string][] = []
  for (const entry of entries) {
    for (let i = 0; i < entry.encodedCalls.length; i++) mergedCalls.push(entry.encodedCalls[i])
  }

  // Isolate batch failures: retry each caller independently so one bad/gas-heavy caller never breaks peers.
  const retryEachSolo = () => {
    for (const entry of entries) {
      entry.executeSolo().then(entry.resolve, entry.reject)
    }
  }

  const executeMerged = () => executeTryAggregate(provider, multicallAddress, mergedCalls, chain, resolvedBlock)
  executeMerged().catch((e: any) => {
    if (e?.isPoolFailure) return executeMerged() // one shared retry instead of one per caller
    throw e
  }).then(
    (returnValues) => {
      // split first, resolve after: an answer that cannot be split per caller (wrong number of results, broken payload)
      // sends every caller to its own request instead of leaving some of them pending forever or handing a caller
      // the results of another one
      const slices: any[][] = []
      try {
        if (returnValues.length !== mergedCalls.length)
          throw new Error(`merged multicall returned ${returnValues.length} results for ${mergedCalls.length} calls`)
        let offset = 0
        for (const entry of entries) {
          const end = offset + entry.encodedCalls.length
          slices.push(returnValues.slice(offset, end))
          offset = end
        }
      } catch (e) {
        return retryEachSolo()
      }
      for (let i = 0; i < entries.length; i++) entries[i].resolve(slices[i])
    },
    (e: any) => {
      if (!e?.isPoolFailure) return retryEachSolo()
      for (const entry of entries) entry.reject(e)
    }
  )
}

function enqueueCoalescedMulticall(
  provider: any,
  chain: Chain,
  resolvedBlock: number | string | undefined,
  multicallAddress: string,
  encodedCalls: [string, string][],
  maxChunkSize: number,
  executeSolo: () => Promise<any[]>,
): Promise<any[]> {
  let providerBuckets = coalesceBucketsByProvider.get(provider)
  if (!providerBuckets) {
    providerBuckets = new Map()
    coalesceBucketsByProvider.set(provider, providerBuckets)
  }
  const bucketKey = `${chain}|${multicallAddress}|${resolvedBlock ?? 'latest'}`
  let bucket = providerBuckets.get(bucketKey)

  // Flush the current bucket before adding this caller if appending would exceed either cap.
  if (bucket && bucket.totalCalls + encodedCalls.length > Math.min(bucket.maxChunkSize, maxChunkSize)) {
    flushCoalesceBucket(providerBuckets, bucketKey, bucket)
    bucket = undefined
  }

  if (!bucket) {
    bucket = {
      entries: [],
      totalCalls: 0,
      scheduled: false,
      flushed: false,
      chain,
      resolvedBlock,
      multicallAddress,
      provider,
      maxChunkSize,
    }
    providerBuckets.set(bucketKey, bucket)
  } else {
    bucket.maxChunkSize = Math.min(bucket.maxChunkSize, maxChunkSize)
  }

  const activeBucket = bucket
  return new Promise<any[]>((resolve, reject) => {
    activeBucket.entries.push({ encodedCalls, resolve, reject, executeSolo })
    activeBucket.totalCalls += encodedCalls.length

    if (activeBucket.totalCalls >= activeBucket.maxChunkSize) {
      flushCoalesceBucket(providerBuckets!, bucketKey, activeBucket)
      return
    }

    if (!activeBucket.scheduled) {
      activeBucket.scheduled = true
      const waitMs = getCoalesceWaitMs()
      if (waitMs > 0) {
        activeBucket.timer = setTimeout(() => flushCoalesceBucket(providerBuckets!, bucketKey, activeBucket), waitMs)
      } else {
        queueMicrotask(() => flushCoalesceBucket(providerBuckets!, bucketKey, activeBucket))
      }
    }
  })
}

async function executeTryAggregate(
  provider: any,
  multicallAddress: string,
  encodedCalls: [string, string][],
  chain: Chain,
  resolvedBlock: number | string | undefined,
): Promise<any[]> {
  const tryAggregateData = TRY_AGGREGATE_INTERFACE.encodeFunctionData(TRY_AGGREGATE_FN, [false, encodedCalls])
  const errorParams: any = { chain, block: resolvedBlock, target: multicallAddress, abi: TRY_AGGREGATE_ABI, provider }
  let rpcCalled = false
  try {
    rpcCalled = true
    const raw = await provider.call({ to: multicallAddress, data: tryAggregateData, blockTag: resolvedBlock })
    errorParams.result = raw
    const decoded = TRY_AGGREGATE_INTERFACE.decodeFunctionResult(TRY_AGGREGATE_FN, raw)
    if (decoded[0].length !== encodedCalls.length) throw new Error(`multicall returned ${decoded[0].length} results for ${encodedCalls.length} calls`)
    return decoded[0]
  } catch (e: any) {
    errorParams.isCallError = true
    const error: any = formError(e, errorParams)
    if (error && typeof error === 'object' && error.isContractFailure === undefined) {
      // Do NOT classify undecodable/truncated RPC payloads (errorParams.result !== undefined) as contract reverts;
      // a lagging/buggy RPC returning `0x` or corrupt bytes must still be retried once.
      error.isContractFailure = !!e?.isContractFailure || isContractRevert(e)
      error.isRpcFailure = rpcCalled && !error.isContractFailure
      error.isPoolFailure = isRpcPoolFailure(e)
    }
    throw error
  }
}

const objInterfaceCache = new WeakMap<object, { contractInterface: ethers.Interface, fd: ethers.FunctionFragment }>()
const strInterfaceCache = new Map<string, { contractInterface: ethers.Interface, fd: ethers.FunctionFragment }>()

function getCachedMulticallInterface(functionABI: any) {
  if (typeof functionABI === 'string') {
    let cached = strInterfaceCache.get(functionABI)
    if (!cached) {
      const contractInterface = new ethers.Interface([functionABI])
      cached = { contractInterface, fd: contractInterface.fragments[0] as ethers.FunctionFragment }
      strInterfaceCache.set(functionABI, cached)
    }
    return cached
  }
  if (functionABI && typeof functionABI === 'object') {
    let cached = objInterfaceCache.get(functionABI)
    if (!cached) {
      const contractInterface = new ethers.Interface([functionABI])
      cached = { contractInterface, fd: contractInterface.fragments[0] as ethers.FunctionFragment }
      objInterfaceCache.set(functionABI, cached)
    }
    return cached
  }
  const contractInterface = new ethers.Interface([functionABI])
  return { contractInterface, fd: contractInterface.fragments[0] as ethers.FunctionFragment }
}

export default async function makeMultiCall(
  functionABI: any,
  calls: {
    contract: string;
    params: any[];
  }[],
  chain: Chain,
  block?: string | number,
  options?: { coalesce?: boolean; maxChunkSize?: number },
): Promise<any> {

  if (!functionABI) throw new Error('Missing ABI parameter')
  if (calls.some(i => !i.contract)) throw new Error('Missing target, abi:' + functionABI)

  if (!isMulticallV3Supported(chain, block)) return makeMultiCallV2(functionABI, calls, chain, block)

  const { contractInterface, fd } = getCachedMulticallInterface(functionABI)
  const emptyCallData = fd.inputs.length === 0 ? fd.selector : null
  const failedEncodingIndexes: number[] = []
  const goodEncodingIndexes: number[] = []
  const encodedCalls: [string, string][] = []

  for (let idx = 0; idx < calls.length; idx++) {
    const c = calls[idx]
    try {
      const data = emptyCallData !== null && (!c.params || c.params.length === 0)
        ? emptyCallData
        : contractInterface.encodeFunctionData(fd, c.params)
      let contract = c.contract
      if (contract?.startsWith('0x')) {
        contract = contract.toLowerCase() // lowercase so a bad EIP-55 checksum does not reject the call - single `call` passes the target as-is to eth_call, so multiCall should accept the same input
        if (!LOWER_EVM_ADDRESS_RE.test(contract)) throw new Error('Invalid address: ' + contract)
      }

      encodedCalls.push([contract, data])
      goodEncodingIndexes.push(idx)
    } catch (e) {
      failedEncodingIndexes.push(idx)
    }
  }

  // if all calls failed encoding, avoid an empty RPC round trip
  if (!encodedCalls.length) {
    return calls.map(c => ({
      input: { params: c.params, target: c.contract },
      success: false,
      output: null,
      error: BAD_ENCODING_ERROR,
    }))
  }

  const resolvedBlock = typeof block === 'string' && block !== 'latest' ? +block : block
  let multicallAddress = getMulticallAddress(chain, resolvedBlock) as string
  if (chain === 'tron') multicallAddress = tronToEvmAddress(multicallAddress)
  const provider = getProvider(chain)
  const executeSolo = async () => {
    try {
      return await executeTryAggregate(provider, multicallAddress, encodedCalls, chain, resolvedBlock)
    } catch (e: any) {
      if (e?.isContractFailure || isContractRevert(e)) throw e
      return await executeTryAggregate(provider, multicallAddress, encodedCalls, chain, resolvedBlock)
    }
  }

  const maxChunkSize = options?.maxChunkSize ?? getDefaultChunkSize(chain)
  const canCoalesce = options?.coalesce !== false
    && process.env.DISABLE_MULTICALL_COALESCING !== 'true'
    && provider != null
    && typeof provider === 'object'
    && encodedCalls.length < maxChunkSize

  const returnValues = canCoalesce
    ? await enqueueCoalescedMulticall(provider, chain, resolvedBlock, multicallAddress, encodedCalls, maxChunkSize, executeSolo)
    : await executeSolo()

  const decodeEntry = (entry: any, originalCall: { contract: string; params: any[] }) => {
    let success = Boolean(entry[0])
    let output: any = null
    let error: any = null
    if (success) {
      try {
        output = convertResults(contractInterface.decodeFunctionResult(fd, entry[1]), { functionABI: fd, chain });
      } catch (e) {
        error = e
        success = false
      }
    } else {
      error = CALL_REVERTED_ERROR
    }
    const res: any = {
      input: {
        params: originalCall.params,
        target: originalCall.contract,
      },
      success,
      output,
    }
    if (error) res.error = error
    return res
  }

  if (!failedEncodingIndexes.length) {
    const out = new Array(calls.length)
    for (let i = 0; i < calls.length; i++) {
      out[i] = decodeEntry(returnValues[i], calls[i])
    }
    return out
  }

  const responses = new Array(calls.length)
  for (let i = 0; i < failedEncodingIndexes.length; i++) {
    const idx = failedEncodingIndexes[i]
    responses[idx] = {
      input: { params: calls[idx].params, target: calls[idx].contract },
      success: false,
      output: null,
      error: BAD_ENCODING_ERROR,
    }
  }
  for (let i = 0; i < goodEncodingIndexes.length; i++) {
    const idx = goodEncodingIndexes[i]
    responses[idx] = decodeEntry(returnValues[i], calls[idx])
  }
  return responses
}
