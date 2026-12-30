import { getLogs } from '.'
import { getHintedBlockSpan, isRangeTooWideError } from './logs.range'

function cappedProvider(cap: number, logsPerBlock = 1) {
  const asked: Array<[number, number]> = []
  return {
    asked,
    getLogs: async ({ fromBlock, toBlock }: any) => {
      if (toBlock - fromBlock + 1 > cap) throw new Error(`eth_getLogs is limited to ${cap} blocks range`)
      asked.push([fromBlock, toBlock])
      const out: any[] = []
      for (let b = fromBlock; b <= toBlock; b++)
        for (let i = 0; i < logsPerBlock; i++)
          out.push({ blockNumber: b, transactionHash: '0x' + b.toString(16), index: i, topics: ['0x'], data: '0x' })
      return out
    },
  } as any
}

const TRANSFER = 'Transfer(address,address,uint256)'
const call = (provider: any, fromBlock: number, toBlock: number) =>
  getLogs({ chain: 'ethereum', provider, topic: TRANSFER, keys: [], fromBlock, toBlock })

test('a split range returns every block exactly once', async () => {
  const provider = cappedProvider(1000)
  const { output } = await call(provider, 1_000_000, 1_004_000)
  const keys = output.map((l: any) => `${l.blockNumber}-${l.index}`)
  expect(output).toHaveLength(4001)
  expect(new Set(keys).size).toBe(4001)
})

test('sub-queries tile the range without overlapping', async () => {
  const provider = cappedProvider(1000)
  await call(provider, 1_000_000, 1_004_000)
  const sorted = [...provider.asked].sort((a, b) => a[0] - b[0])
  for (const [from, to] of sorted) expect(to - from + 1).toBeLessThanOrEqual(1000)
  for (let i = 1; i < sorted.length; i++) expect(sorted[i][0]).toBe(sorted[i - 1][1] + 1)
  expect(sorted[0][0]).toBe(1_000_000)
  expect(sorted[sorted.length - 1][1]).toBe(1_004_000)
})

test('a single block range is fetched, not skipped', async () => {
  const provider = cappedProvider(1000, 3)
  const { output } = await call(provider, 1_000_000, 1_000_000)
  expect(output).toHaveLength(3)
  expect(provider.asked).toEqual([[1_000_000, 1_000_000]])
})

test('a cap below 1000 blocks is still reachable', async () => {
  const provider = cappedProvider(50)
  const { output } = await call(provider, 1_000_000, 1_002_000)
  expect(output).toHaveLength(2001)
  expect(new Set(output.map((l: any) => l.blockNumber)).size).toBe(2001)
})

test('a stated cap is used directly instead of halving down to it', async () => {
  const provider = cappedProvider(112)
  await call(provider, 1_000_000, 1_002_000)
  expect(provider.asked.length).toBe(Math.ceil(2001 / 112))
})

test('an error that is not about the range is not retried at a narrower span', async () => {
  let calls = 0
  const provider: any = {
    getLogs: async () => { calls++; throw new Error('Unauthorized: You must authenticate your request') },
  }
  await expect(call(provider, 1_000_000, 1_100_000)).rejects.toThrow(/Unauthorized/)
  expect(calls).toBe(1)
})

test('a stated cap below a snap point is used as stated, not snapped up past it', async () => {
  const provider = cappedProvider(800)
  await call(provider, 1_000_000, 1_002_000)
  expect(provider.asked.length).toBe(Math.ceil(2001 / 800))
  for (const [from, to] of provider.asked) expect(to - from + 1).toBeLessThanOrEqual(800)
})

test('a request-rate error is not retried at a narrower span', async () => {
  let calls = 0
  const provider: any = {
    getLogs: async () => { calls++; throw new Error('Rate limited to 10 requests per second') },
  }
  await expect(call(provider, 1_000_000, 1_010_000)).rejects.toThrow(/Rate limited/)
  expect(calls).toBe(1)
})

test('a range needing more sub-queries than the budget fails instead of crawling', async () => {
  const provider = cappedProvider(1)
  await expect(call(provider, 1_000_000, 1_100_000)).rejects.toThrow()
})

test('parallel chunking preserves ascending block order even when a later chunk resolves first or a mid-window chunk narrows', async () => {
  let inFlight = 0
  let maxInFlight = 0
  const provider: any = {
    getLogs: async ({ fromBlock, toBlock }: any) => {
      if (toBlock - fromBlock + 1 > 1000) throw new Error('eth_getLogs is limited to 1000 blocks range')
      // simulate higher log density in [1_002_000, 1_002_999] requiring a narrower span mid-window
      if (fromBlock <= 1_002_500 && toBlock >= 1_002_500 && toBlock - fromBlock + 1 > 500) {
        throw new Error('Log response size exceeded. Maximum allowed number of requested blocks is 500')
      }
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      // delay earlier blocks slightly longer to ensure out-of-order completion still yields ordered output
      const delay = fromBlock < 1_002_000 ? 15 : 2
      await new Promise((r) => setTimeout(r, delay))
      inFlight--
      return [{ blockNumber: fromBlock, transactionHash: '0x' + fromBlock.toString(16), index: 0, topics: ['0x'], data: '0x' }]
    },
  }
  const { output } = await call(provider, 1_000_000, 1_004_999)
  expect(maxInFlight).toBeGreaterThan(1)
  const blocks = output.map((l: any) => l.blockNumber)
  expect(blocks).toEqual([...blocks].sort((a, b) => a - b))
  expect(blocks[0]).toBe(1_000_000)
  expect(blocks).toContain(1_002_000)
  expect(blocks).toContain(1_002_500)
})

describe('range hints', () => {
  test.each([
    ['Block range too large: maximum allowed is 50 blocks on your current plan', 50],
    ['eth_getLogs is limited to 0 - 50 blocks range', 50],
    ['log query range must not exceed 25 blocks', 25],
    ['query exceeds max block range 10000 for this key', 10000],
    ['Log response size exceeded. Maximum allowed number of requested blocks is 112', 112],
    ['query exceeds max results 20000, retry with the range 26174185-26174468', 284],
    ['eth_getLogs is limited to 50 blocks range for this API key', 50],
    ['eth_getLogs is limited to 800 blocks range', 800],
    ['archive node block range limited to 1000 blocks', 1000],
    // answers of public rpcs to a 200k block eth_getLogs, 2026-12-21
    ['maximum [from, to] blocks distance: 10000', 10000], // cosmos evm: cronos, injective, nibiru
    ['maximum [from, to] blocks distance: 1024', 1024], // rpc.stable.xyz
    ['Request failed with status code 400: ranges over 100 blocks are not supported on free plan', 100], // drpc
    ['Request failed with status code 429: public eth_getLogs is limited to 100 blocks', 100], // sentio
    ['Request failed with status code 400: block range greater than 1000 max', 1000], // b2-mainnet.alt.technology
    ['Request failed with status code 400: param error; The block range is too large. Consider narrowing it down to within 1,000 blocks.', 1000], // rpc.pharos.xyz
    ['Error:\n  Cannot request logs over more than 500 blocks\n', 500], // node.mainnet.etherlink.com
    ['eth_getLogs range exceeds fallback limit 10000 blocks', 10000], // infra.originstake.com/pharos
    ['query exceeds max block range 10,000', 10000],
    ['Block range too large: maximum allowed is 10,000 blocks', 10000],
    ['eth_getLogs is limited to 10,000 blocks', 10000],
  ])('%s', (msg, span) => {
    expect(getHintedBlockSpan(new Error(msg as string))).toBe(span)
    expect(isRangeTooWideError(new Error(msg as string))).toBe(true)
  })

  test.each([
    'block range exceeds request limit of 1000 blocks',
    'E_LOGS_RANGE_EXCEEDED', // rpc.matchain.io
    'Block range is too large', // node.mainnet.etherlink.com
    'getLogs request exceeded max allowed range', // erpc: rpc.tac.build, infra.originstake.com/pharos
  ])('a range complaint without a stated cap still narrows: %s', (msg) => {
    expect(isRangeTooWideError(new Error(msg))).toBe(true)
    expect(getHintedBlockSpan(new Error(msg))).toBeUndefined()
  })

  // tenderly public gateways (in the pool of boba and many other chains): the message is generic, the reason is in `data`
  test('reads the reason tenderly states in the data of an "invalid params" error', () => {
    const poolError = {
      llamaRPCError: true,
      errors: [{
        host: 'https://gateway.tenderly.co/public/boba-ethereum', error: 'invalid params', jsonRpcError: true,
        data: 'Block range too large: maximum 9000 blocks without an access key. Try [0x2937608, 0x2939930], or use an access key for larger ranges.',
      }],
    }
    expect(isRangeTooWideError(poolError)).toBe(true)
    expect(getHintedBlockSpan(poolError)).toBe(9000)
    expect(isRangeTooWideError({ llamaRPCError: true, errors: [{ host: 'a', error: 'invalid params', jsonRpcError: true }] })).toBe(false)
  })

  test('reads the cap erpc states in the structured part of the error', () => {
    const poolError = {
      llamaRPCError: true,
      errors: [
        { host: 'a', error: 'Request failed with status code 400: ranges over 100 blocks are not supported on free plan', jsonRpcError: false },
        {
          host: 'b', error: 'getLogs request exceeded max allowed range', jsonRpcError: true,
          data: { code: 'ErrGetLogsExceededMaxAllowedRange', message: 'getLogs request exceeded max allowed range', details: { requestRange: 200001, maxAllowedRange: 3000 } },
        },
      ],
    }
    expect(isRangeTooWideError(poolError)).toBe(true)
    expect(getHintedBlockSpan(poolError)).toBe(3000)
  })

  // the pool that failed every stable adapter from 2026-12-18: only rpc.stable.xyz serves more than 100 blocks
  test('the stable pool narrows to the one rpc that can serve the range', async () => {
    const asked: Array<[number, number]> = []
    const poolProvider: any = {
      getLogs: async ({ fromBlock, toBlock }: any) => {
        if (toBlock - fromBlock > 1024) {
          const err: any = new Error('all rpcs failed')
          err.llamaRPCError = true
          err.errors = [
            { host: 'sentio', error: 'Request failed with status code 429: public eth_getLogs is limited to 100 blocks', jsonRpcError: false },
            { host: 'stable', error: 'maximum [from, to] blocks distance: 1024', jsonRpcError: true },
            { host: 'drpc', error: 'Request failed with status code 400: ranges over 100 blocks are not supported on free plan', jsonRpcError: false },
          ]
          throw err
        }
        asked.push([fromBlock, toBlock])
        return []
      },
    }
    await call(poolProvider, 51_023_609, 51_389_158)
    expect(asked).toHaveLength(Math.ceil(365_550 / 1024))
    expect(asked[0][0]).toBe(51_023_609)
    expect(asked[asked.length - 1][1]).toBe(51_389_158)
  })

  test.each([
    'Unauthorized: You must authenticate your request',
    'method not available',
    'Archive requests require a personal token',
    'archive mode not enabled on this node',
    'Rate limited to 10 requests per second',
    'Too Many Requests',
    'Invalid API key',
    'API key is missing',
    'request timed out',
    'exceeded max concurrent connections',
    'exceeded max quota for this key',
    'Your quota exceeds the limit',
    'Compute units per second exceeded max limit',
    'Your plan is limited to 100000 compute units per day',
    'request exceeds the limit: throttled',
    'usage exceeds the maximum daily request limit',
    'usage exceeds the maximum monthly limit',
  ])('not a range complaint: %s', (msg) => {
    expect(isRangeTooWideError(new Error(msg))).toBe(false)
  })

  test('reads the message out of a wrapped error', () => {
    const wrapped = { info: { error: { code: -32602, message: 'query exceeds max block range 10000' } } }
    expect(getHintedBlockSpan(wrapped)).toBe(10000)
    expect(isRangeTooWideError(wrapped)).toBe(true)
  })

  test('one unrelated rpc error in a pool does not veto range narrowing from another rpc', async () => {
    const asked: Array<[number, number]> = []
    const poolProvider: any = {
      getLogs: async ({ fromBlock, toBlock }: any) => {
        if (toBlock - fromBlock + 1 > 1000) {
          const err: any = new Error('all rpcs failed')
          err.llamaRPCError = true
          err.errors = [
            { message: 'rate limit exceeded' },
            { message: 'Unauthorized: invalid api key' },
            { message: 'eth_getLogs is limited to 1000 blocks range' },
          ]
          throw err
        }
        asked.push([fromBlock, toBlock])
        return []
      },
    }
    await call(poolProvider, 1_000_000, 1_002_500)
    expect(asked).toHaveLength(3)
    expect(Math.max(...asked.map(([f, t]) => t - f + 1))).toBeLessThanOrEqual(1000)
  })

  test('takes the largest block span hint across rpcs in a pool', () => {
    const poolError = {
      llamaRPCError: true,
      errors: [
        { message: 'eth_getLogs is limited to 1000 blocks range' },
        { message: 'query exceeds max block range 10000' },
        { message: 'rate limit exceeded' },
      ],
    }
    expect(isRangeTooWideError(poolError)).toBe(true)
    expect(getHintedBlockSpan(poolError)).toBe(10000)
  })

  test.each([
    'timeout of 30000ms exceeded',
    'Request failed with status code 413',
    'Request failed with status code 504',
    '504 Gateway Timeout',
    'Payload Too Large',
  ])('treats %s as a range-too-wide complaint', (msg) => {
    expect(isRangeTooWideError(new Error(msg))).toBe(true)
  })

  test('falls back to halving when one rpc gives a tiny cap and another complains about range without a cap', async () => {
    const asked: Array<[number, number]> = []
    const poolProvider: any = {
      getLogs: async ({ fromBlock, toBlock }: any) => {
        if (toBlock - fromBlock + 1 > 10_000) {
          const err: any = new Error('all rpcs failed')
          err.llamaRPCError = true
          err.errors = [
            { host: 'drpc', error: 'Request failed with status code 400: ranges over 100 blocks are not supported on free plan', jsonRpcError: false },
            { host: 'wider', error: 'Block range is too large', jsonRpcError: true },
          ]
          throw err
        }
        asked.push([fromBlock, toBlock])
        return []
      },
    }
    expect(getHintedBlockSpan({
      llamaRPCError: true,
      errors: [
        { error: 'ranges over 100 blocks are not supported on free plan' },
        { error: 'Block range is too large' },
      ],
    })).toBe(100)
    // 250k blocks: minBlockSpan = 125; jumping to 100 would abort, halving discovers the 10k-block rpc
    await call(poolProvider, 1_000_000, 1_249_999)
    expect(asked.length).toBeLessThanOrEqual(30)
  })

  test('timeout/504/413 on another rpc does not discard a known-good cap', async () => {
    let failedRounds = 0
    const asked: Array<[number, number]> = []
    const poolProvider: any = {
      getLogs: async ({ fromBlock, toBlock }: any) => {
        if (toBlock - fromBlock + 1 > 200) {
          failedRounds++
          const err: any = new Error('all rpcs failed')
          err.llamaRPCError = true
          err.errors = [
            { host: 'capped', error: 'eth_getLogs is limited to 200 blocks', jsonRpcError: true },
            { host: 'slow', error: 'timeout of 40000ms exceeded (hard deadline)', jsonRpcError: false },
          ]
          throw err
        }
        asked.push([fromBlock, toBlock])
        return []
      },
    }
    // 365,550 blocks: minBlockSpan = 183; jumping straight to 200 succeeds in 1 failed round (halving 250 -> 125 would throw)
    await call(poolProvider, 1_000_000, 1_365_549)
    expect(failedRounds).toBe(1)
    expect(asked).toHaveLength(Math.ceil(365_550 / 200))
  })

  test('uses the stated cap as a floor when halving alongside an unhinted range complaint', async () => {
    const asked: Array<[number, number]> = []
    const poolProvider: any = {
      getLogs: async ({ fromBlock, toBlock }: any) => {
        if (toBlock - fromBlock + 1 > 200) {
          const err: any = new Error('all rpcs failed')
          err.llamaRPCError = true
          err.errors = [
            { host: 'capped', error: 'eth_getLogs is limited to 200 blocks', jsonRpcError: true },
            { host: 'unhinted', error: 'Block range is too large', jsonRpcError: true },
          ]
          throw err
        }
        asked.push([fromBlock, toBlock])
        return []
      },
    }
    // 365,550 blocks: minBlockSpan = 183; halving clamps at the 200-block floor instead of stepping to 125 and throwing
    await call(poolProvider, 1_000_000, 1_365_549)
    expect(asked).toHaveLength(Math.ceil(365_550 / 200))
  })

  test('recognizes structured maxAllowedRange even when message is generic', () => {
    const poolError = {
      llamaRPCError: true,
      errors: [{ host: 'erpc', error: 'invalid params', jsonRpcError: true, data: { details: { maxAllowedRange: 3000 } } }],
    }
    expect(isRangeTooWideError(poolError)).toBe(true)
    expect(getHintedBlockSpan(poolError)).toBe(3000)
  })
})
