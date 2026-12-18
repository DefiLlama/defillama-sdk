import { ethers } from "ethers";
import { Chain, getProvider } from "../general";
import convertResults from "./convertResults";
import makeMultiCallV2 from './multicall'
import { isContractRevert } from "./rpcCall";
import { isMulticallV3Supported, getMulticallAddress } from "./multicall3Config";
import { formError, tronToEvmAddress } from "../util/common";

export { isMulticallV3Supported, getMulticallAddress }

const LOWER_EVM_ADDRESS_RE = /^0x[0-9a-f]{40}$/
const TRY_AGGREGATE_ABI = 'function tryAggregate(bool requireSuccess, tuple(address target, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)'
const TRY_AGGREGATE_INTERFACE = new ethers.Interface([TRY_AGGREGATE_ABI])
const TRY_AGGREGATE_FN = TRY_AGGREGATE_INTERFACE.fragments[0] as ethers.FunctionFragment
const CALL_REVERTED_ERROR = new Error('Call reverted')
const BAD_ENCODING_ERROR = new Error('Bad encoding')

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
  const tryAggregateData = TRY_AGGREGATE_INTERFACE.encodeFunctionData(TRY_AGGREGATE_FN, [false, encodedCalls])

  let returnValues: any
  try {
    returnValues = await _call()
  } catch (e) {
    if (isContractRevert(e)) throw e
    // debugLog(chain, 'Multicall failed, retrying call...')
    returnValues = await _call()
  }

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

  async function _call() {
    const errorParams: any = { chain, block: resolvedBlock, target: multicallAddress, abi: TRY_AGGREGATE_ABI, provider }
    let rpcCalled = false
    try {
      rpcCalled = true
      const raw = await provider.call({ to: multicallAddress, data: tryAggregateData, blockTag: resolvedBlock })
      errorParams.result = raw
      const decoded = TRY_AGGREGATE_INTERFACE.decodeFunctionResult(TRY_AGGREGATE_FN, raw)
      return decoded[0]
    } catch (e: any) {
      errorParams.isCallError = true
      const error: any = formError(e, errorParams)
      if (error && typeof error === 'object' && error.isContractFailure === undefined) {
        error.isContractFailure = !!e?.isContractFailure || errorParams.result !== undefined || isContractRevert(e)
        error.isRpcFailure = rpcCalled && !error.isContractFailure
      }
      throw error
    }
  }
}
