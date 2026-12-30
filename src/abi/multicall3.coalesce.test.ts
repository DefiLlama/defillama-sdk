import { ethers } from 'ethers'
import { setProvider } from '../general'
import makeMultiCall from './multicall3'

const TRY_AGGREGATE_IFACE = new ethers.Interface([
  'function tryAggregate(bool requireSuccess, tuple(address target, bytes callData)[] calls) payable returns (tuple(bool success, bytes returnData)[] returnData)',
])
const UINT8_IFACE = new ethers.Interface(['function decimals() view returns (uint8)'])
const STR_IFACE = new ethers.Interface(['function symbol() view returns (string)'])

const TOKEN_A = '0x0000000000000000000000000000000000000001'
const TOKEN_B = '0x0000000000000000000000000000000000000002'

describe('multicall3 micro-batch coalescer', () => {
  test('coalesces concurrent makeMultiCall calls on the same chain/block into a single tryAggregate RPC call', async () => {
    const providerCall = jest.fn(async ({ data }: { data: string }) => {
      const [, calls] = TRY_AGGREGATE_IFACE.decodeFunctionData('tryAggregate', data)
      const encoded = calls.map(([, callData]: [string, string]) => {
        if (callData === UINT8_IFACE.getFunction('decimals')!.selector) {
          return [true, UINT8_IFACE.encodeFunctionResult('decimals', [6])]
        }
        return [true, STR_IFACE.encodeFunctionResult('symbol', ['USDC'])]
      })
      return TRY_AGGREGATE_IFACE.encodeFunctionResult('tryAggregate', [encoded])
    })

    setProvider('ethereum', { call: providerCall } as any)

    const [decRes, symRes] = await Promise.all([
      makeMultiCall('function decimals() view returns (uint8)', [{ contract: TOKEN_A, params: [] }], 'ethereum', 'latest'),
      makeMultiCall('function symbol() view returns (string)', [{ contract: TOKEN_B, params: [] }], 'ethereum', 'latest'),
    ])

    expect(providerCall).toHaveBeenCalledTimes(1)
    expect(decRes).toHaveLength(1)
    expect(decRes[0].output).toBe('6')
    expect(symRes).toHaveLength(1)
    expect(symRes[0].output).toBe('USDC')
  })

  test('isolates failures by retrying each caller independently when a coalesced batch throws', async () => {
    const providerCall = jest.fn(async ({ data }: { data: string }) => {
      const [, calls] = TRY_AGGREGATE_IFACE.decodeFunctionData('tryAggregate', data)
      if (calls.length > 1) throw new Error('batch out of gas')
      if (calls[0][0].toLowerCase() === TOKEN_A) {
        return TRY_AGGREGATE_IFACE.encodeFunctionResult('tryAggregate', [
          [[true, UINT8_IFACE.encodeFunctionResult('decimals', [18])]],
        ])
      }
      throw { llamaRPCError: true, method: 'call', errors: [{ host: 'a', error: 'execution reverted', jsonRpcError: true }] }
    })

    setProvider('ethereum', { call: providerCall } as any)

    const [ok, bad] = await Promise.allSettled([
      makeMultiCall('function decimals() view returns (uint8)', [{ contract: TOKEN_A, params: [] }], 'ethereum', 'latest'),
      makeMultiCall('function decimals() view returns (uint8)', [{ contract: TOKEN_B, params: [] }], 'ethereum', 'latest'),
    ])

    expect(ok.status).toBe('fulfilled')
    if (ok.status === 'fulfilled') expect(ok.value[0].output).toBe('18')
    expect(bad.status).toBe('rejected')
    expect(providerCall).toHaveBeenCalledTimes(3) // 1 combined + 2 solo retries
  })

  test('a merged answer with the wrong number of results sends each caller to its own request', async () => {
    const providerCall = jest.fn(async ({ data }: { data: string }) => {
      const [, calls] = TRY_AGGREGATE_IFACE.decodeFunctionData('tryAggregate', data)
      // a broken node drops the last result of a batch
      const answered = calls.length > 1 ? calls.slice(0, -1) : calls
      const encoded = answered.map(([target]: [string, string]) =>
        [true, UINT8_IFACE.encodeFunctionResult('decimals', [target.toLowerCase() === TOKEN_A ? 6 : 18])])
      return TRY_AGGREGATE_IFACE.encodeFunctionResult('tryAggregate', [encoded])
    })

    setProvider('ethereum', { call: providerCall } as any)

    const [a, b] = await Promise.all([
      makeMultiCall('function decimals() view returns (uint8)', [{ contract: TOKEN_A, params: [] }], 'ethereum', 'latest'),
      makeMultiCall('function decimals() view returns (uint8)', [{ contract: TOKEN_B, params: [] }], 'ethereum', 'latest'),
    ])

    expect(a[0].output).toBe('6')
    expect(b[0].output).toBe('18')
    expect(providerCall).toHaveBeenCalledTimes(3) // 1 combined + 1 per caller
  })

  test('does not double-send when an early flush runs before the queued microtask fires', async () => {
    const providerCall = jest.fn(async ({ data }: { data: string }) => {
      const [, calls] = TRY_AGGREGATE_IFACE.decodeFunctionData('tryAggregate', data)
      const encoded = calls.map(() => [true, UINT8_IFACE.encodeFunctionResult('decimals', [6])])
      return TRY_AGGREGATE_IFACE.encodeFunctionResult('tryAggregate', [encoded])
    })

    setProvider('ethereum', { call: providerCall } as any)

    // maxChunkSize: 2 causes the 2nd call to trigger an early flush synchronously,
    // before the microtask scheduled by the 1st call runs.
    const [r1, r2] = await Promise.all([
      makeMultiCall('function decimals() view returns (uint8)', [{ contract: TOKEN_A, params: [] }], 'ethereum', 'latest', { maxChunkSize: 2 }),
      makeMultiCall('function decimals() view returns (uint8)', [{ contract: TOKEN_B, params: [] }], 'ethereum', 'latest', { maxChunkSize: 2 }),
    ])
    // Let any stray microtasks flush
    await new Promise(r => setTimeout(r, 10))

    expect(r1[0].output).toBe('6')
    expect(r2[0].output).toBe('6')
    expect(providerCall).toHaveBeenCalledTimes(1)
  })

  test('retries once on an undecodable 0x multicall response instead of treating it as a contract revert', async () => {
    let attempt = 0
    const providerCall = jest.fn(async () => {
      attempt++
      if (attempt === 1) return '0x'
      return TRY_AGGREGATE_IFACE.encodeFunctionResult('tryAggregate', [
        [[true, UINT8_IFACE.encodeFunctionResult('decimals', [18])]],
      ])
    })

    setProvider('ethereum', { call: providerCall } as any)

    const res = await makeMultiCall(
      'function decimals() view returns (uint8)',
      [{ contract: TOKEN_A, params: [] }],
      'ethereum',
      'latest',
      { coalesce: false },
    )
    expect(res[0].output).toBe('18')
    expect(providerCall).toHaveBeenCalledTimes(2)
  })

  test('respects coalesce: false so explicit small chunkSize batches are never re-merged', async () => {
    const providerCall = jest.fn(async ({ data }: { data: string }) => {
      const [, calls] = TRY_AGGREGATE_IFACE.decodeFunctionData('tryAggregate', data)
      const encoded = calls.map(() => [true, UINT8_IFACE.encodeFunctionResult('decimals', [8])])
      return TRY_AGGREGATE_IFACE.encodeFunctionResult('tryAggregate', [encoded])
    })

    setProvider('ethereum', { call: providerCall } as any)

    await Promise.all([
      makeMultiCall('function decimals() view returns (uint8)', [{ contract: TOKEN_A, params: [] }], 'ethereum', 'latest', { coalesce: false }),
      makeMultiCall('function decimals() view returns (uint8)', [{ contract: TOKEN_B, params: [] }], 'ethereum', 'latest', { coalesce: false }),
    ])

    expect(providerCall).toHaveBeenCalledTimes(2)
  })
})
