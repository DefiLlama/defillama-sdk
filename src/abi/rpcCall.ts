import { ethers } from "ethers"
import { DEBUG_ENABLED, debugLog } from "../util/debugLog"
import { getMaxParallelRequests } from "../util/env"
import { RATE_LIMIT_PATTERN } from "../util/rpcErrors"

const COUNTERS: Record<string, Counter> = {}

export async function call(provider: ethers.AbstractProvider, data: ethers.JsonRpcTransactionRequest, block?: string | number, chain?: string, options = { retry: true }): Promise<any> {

  const retry = options.retry ?? true;
  (data as any).blockTag = block
  if (!chain) chain = 'noChain'
  const counter: Counter = getChainCounter(chain)
  const currentId = counter.requestCount++
  const chainMaxParallelCalls = getMaxParallelRequests(chain)
  if (!provider) throw new Error('Provider not found for chain: ' + chain)

  if (counter.activeWorkers >= chainMaxParallelCalls) {
    await new Promise<void>(resolve => counter.queue.push(resolve))
  }

  counter.activeWorkers++

  if (DEBUG_ENABLED) {
    const queued = counter.queue.length - counter.head
    const showEveryX = queued > 100 ? 50 : 10 // show log fewer times if lot more are queued up
    if (currentId % showEveryX === 0) debugLog(`chain: ${chain} request #: ${currentId} queue: ${queued} active requests: ${counter.activeWorkers}`)
  }

  let response
  try {
    response = await provider.call(data as any)
    onComplete()
  } catch (e) {
    onComplete()
    if (retry && !isContractRevert(e))
      return call(provider, data, block, chain, { ...options, retry: false })
    throw e
  }

  return response

  function onComplete() {
    counter.activeWorkers--
    if (counter.head < counter.queue.length) {
      let next: (() => void) | undefined
      if (counter.pickFromTop) {
        next = counter.queue[counter.head++]
        if (counter.head > 64 && counter.head * 2 >= counter.queue.length) {
          counter.queue = counter.queue.slice(counter.head)
          counter.head = 0
        }
      } else {
        next = counter.queue.pop()
      }
      counter.pickFromTop = !counter.pickFromTop
      next?.()
    }
  }
}

const revertPattern = /revert|invalid opcode|out of gas|invalid jump|stack underflow|stack overflow|bad instruction/i

// true only when a node executed the call and the EVM rejected it. Anything else (rpc down, timeout, rate limit, bad
// response) is an rpc failure: it says nothing about the contract and must surface as an error, never as a null result.
export function isContractRevert(e: any): boolean {
  if (!e || typeof e !== 'object') return false
  if (e.llamaRPCError)
    return Array.isArray(e.errors) && e.errors.some((i: any) => i?.jsonRpcError && revertPattern.test(String(i.error?.message ?? i.error)))
  return e.code === 'CALL_EXCEPTION' // ethers provider registered through setProvider
}

const rpcRefusedPattern = /\b503\b|ECONNREFUSED|ENOTFOUND|status code 40[13]\b|unauthori[sz]ed|forbidden|api ?key/i

// true when no rpc could take the request at all, so sending it again in smaller pieces only adds load. Timeouts and
// other 5xx are left out on purpose: a batch that is too heavy fails that way too, and splitting it helps
export function isRpcPoolFailure(e: any): boolean {
  if (e?.llamaRPCError)
    return Array.isArray(e.errors) && e.errors.length > 0 && !isContractRevert(e)
      && e.errors.every((i: any) => {
        const message = String(i?.error?.message ?? i?.error)
        return RATE_LIMIT_PATTERN.test(message) || rpcRefusedPattern.test(message)
      })
  return /No RPCs available/i.test(String(e?.message))
}

function getChainCounter(chain: string) {
  if (!COUNTERS[chain])
    COUNTERS[chain] = {
      activeWorkers: 0,
      queue: [],
      head: 0,
      requestCount: 0,
      pickFromTop: true,
    }
  return COUNTERS[chain]
}

interface Counter {
  activeWorkers: number;
  requestCount: number;
  queue: (() => void)[];
  head: number;
  pickFromTop: boolean;
}