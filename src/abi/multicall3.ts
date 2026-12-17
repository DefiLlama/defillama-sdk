import { ethers } from "ethers";
import { Chain } from "../general";
import convertResults from "./convertResults";
import makeMultiCallV2 from './multicall'
import { call } from './index'
import { isContractRevert } from "./rpcCall";
import { isMulticallV3Supported, getMulticallAddress } from "./multicall3Config";

export { isMulticallV3Supported, getMulticallAddress }

const LOWER_EVM_ADDRESS_RE = /^0x[0-9a-f]{40}$/
const TRY_AGGREGATE_ABI = 'function tryAggregate(bool requireSuccess, tuple(address target, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)'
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
  const failedEncodingIndexes: number[] = []
  const goodEncodingIndexes: number[] = []
  const goodCalls: any = []

  const contractCalls = calls.map((call, idx) => {
    try {

      const data = contractInterface.encodeFunctionData(fd, call.params)
      let contract = call.contract
      if (contract?.startsWith('0x')) {
        contract = contract.toLowerCase() // lowercase so a bad EIP-55 checksum does not reject the call - single `call` passes the target as-is to eth_call, so multiCall should accept the same input
        if (!LOWER_EVM_ADDRESS_RE.test(contract)) throw new Error('Invalid address: ' + contract)
      }

      goodCalls.push(call)
      goodEncodingIndexes.push(idx)

      return {
        to: contract,
        data,
      }
    } catch (e) {
      failedEncodingIndexes.push(idx)
    }
  })


  // if some calls failed to encode, we fetch the good ones and fill the rest with null
  if (failedEncodingIndexes.length) {

    const goodCallResponses = await makeMultiCall(functionABI, goodCalls, chain, block)
    const responses: any[] = []

    failedEncodingIndexes.forEach(idx => {
      responses[idx] = { input: { params: calls[idx].params, target: calls[idx].contract }, success: false, output: null, error: new Error('Bad encoding') }
    })

    goodEncodingIndexes.forEach((goodIdx, i) => {
      responses[goodIdx] = goodCallResponses[i]
    })

    return responses
  }

  let returnValues: any
  try {
    await _call()
  } catch (e) {
    if (isContractRevert(e)) throw e
    // debugLog(chain, 'Multicall failed, retrying call...')
    await _call()
  }

  return returnValues.map(([success, values]: any, index: number) => {
    let output = null
    let error = null
    try {
      output = convertResults(contractInterface.decodeFunctionResult(fd, values), { functionABI: fd, chain });
    } catch (e) {
      error = e
      success = false
    }
    const res: any = {
      input: {
        params: calls[index].params,
        target: calls[index].contract,
      },
      success, output,
    }
    if (error) res.error = error
    return res;
  });

  async function _call() {
    const multicallAddress = getMulticallAddress(chain, block) as string
    const { output: returnData } = await call({ chain, block, target: multicallAddress, abi: TRY_AGGREGATE_ABI, params: [false, contractCalls.map((call: any) => [call.to, call.data])] })
    returnValues = returnData;
  }
}
