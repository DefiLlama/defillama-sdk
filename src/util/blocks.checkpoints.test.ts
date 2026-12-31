// Unit tests for block checkpoints, earliest-block caching, >1h halt handling,
// pruning regex ("first retained block"), null providers, and stale head caching.

const mockGetBlock = jest.fn()
let mockProviderNull = false

jest.mock('../general', () => ({
  getProvider: () => (mockProviderNull ? null : { getBlock: mockGetBlock }),
}))
jest.mock('./cache', () => ({
  ...jest.requireActual('./cache'),
  getTempLocalCache: () => ({ data: {}, saveCacheFile: () => { } }),
}))

const MOCK_CHECKPOINTS = {
  testchain: {
    genesis: [1, 1_700_000_000],
    points: [
      [1, 1_700_000_000],
      [100_000, 1_702_592_000], // +30d, ~25.92s/block
      [200_000, 1_705_184_000], // +60d
    ],
  },
}

jest.mock('./blockCheckpoints.json', () => MOCK_CHECKPOINTS, { virtual: true })

function loadBlocks(): typeof import('./blocks') {
  let mod: any
  jest.isolateModules(() => { mod = require('./blocks') })
  return mod
}

beforeEach(() => {
  jest.clearAllMocks()
  mockProviderNull = false
  delete process.env.BLOCK_SERVICE_URL
  delete process.env.SDK_BLOCK_SERVICE_URL
  delete process.env.LLAMA_SDK_BLOCK_SERVICE_URL
})

describe('blocks optimizations', () => {
  test('uses static monthly checkpoints to bracket historical lookups without calling latest or recentBlockTime', async () => {
    const blocks = loadBlocks()
    // Target halfway between checkpoint 100_000 (1_702_592_000) and 200_000 (1_705_184_000)
    const targetTs = 1_703_888_000 // exact midpoint -> block 150_000
    mockGetBlock.mockImplementation(async (h: number | string) => {
      if (h === 'latest') throw new Error('should not query latest when bracketed by checkpoints')
      const n = Number(h)
      const ts = Math.round(1_702_592_000 + ((n - 100_000) * 2_592_000) / 100_000)
      return { number: n, timestamp: ts }
    })

    const res = await blocks.lookupBlock(targetTs, { chain: 'testchain' as any, allowedTimeRange: 60 })
    expect(res.block).toBe(150_000)
    expect(mockGetBlock).toHaveBeenCalledTimes(1)
    expect(mockGetBlock).not.toHaveBeenCalledWith('latest')
  })

  test('fails fast in 0 RPC calls for timestamps before static genesis checkpoint', async () => {
    const blocks = loadBlocks()
    await expect(
      blocks.lookupBlock(1_699_000_000, { chain: 'testchain' as any })
    ).rejects.toThrow(/before the earliest available block 1/)
    expect(mockGetBlock).not.toHaveBeenCalled()
  })

  test('learns floor block timestamp at runtime (including bsc) so repeated pre-history lookups make 0 RPC calls', async () => {
    const blocks = loadBlocks()
    const headTs = Math.floor(Date.now() / 1000) - 10
    const floorTs = 1_598_671_449 // BSC launch ~2020-08-29
    mockGetBlock.mockImplementation(async (h: number | string) => {
      if (h === 'latest') return { number: 50_000_000, timestamp: headTs }
      const n = Number(h)
      if (n <= 100) return { number: n, timestamp: floorTs + n * 3 }
      return { number: n, timestamp: Math.round(floorTs + ((n - 100) * (headTs - floorTs)) / 49_999_900) }
    })

    // First pre-genesis request for BSC must throw before-history (not return block 100)
    await expect(
      blocks.lookupBlock(1_564_444_799, { chain: 'bsc', allowedTimeRange: 30 })
    ).rejects.toThrow(/before the earliest available block/)
    expect(mockGetBlock).toHaveBeenCalled()

    // Second pre-genesis request hits the runtime-learned earliestKnownBlock with 0 RPC calls
    mockGetBlock.mockClear()
    await expect(
      blocks.lookupBlock(1_560_000_000, { chain: 'bsc', allowedTimeRange: 30 })
    ).rejects.toThrow(/before the earliest available block/)
    expect(mockGetBlock).not.toHaveBeenCalled()
  })

  test('allows proven adjacent blocks N and N+1 across a >1h chain halt on non-bsc chains', async () => {
    const blocks = loadBlocks()
    const headTs = Math.floor(Date.now() / 1000) - 10
    const haltBeforeTs = headTs - 10_000
    const haltAfterTs = headTs - 1_000 // 9,000s (2.5h) gap between block 999 and 1000
    mockGetBlock.mockImplementation(async (h: number | string) => {
      if (h === 'latest') return { number: 1500, timestamp: headTs }
      const n = Number(h)
      if (n <= 999) return { number: n, timestamp: haltBeforeTs - (999 - n) * 2 }
      return { number: n, timestamp: haltAfterTs + (n - 1000) * 2 }
    })

    // Timestamp falls 5,000s (> 1h) after block 999 and 4,000s before block 1000
    const targetTs = haltBeforeTs + 5_000
    const res = await blocks.lookupBlock(targetTs, { chain: 'taiko' as any, allowedTimeRange: 0 })
    expect(res.block).toBe(999)
    expect(res.timestamp).toBe(haltBeforeTs)
  })

  test('parses "first retained block is <N>" pruning messages (zero/reth format)', async () => {
    const blocks = loadBlocks()
    const headTs = Math.floor(Date.now() / 1000) - 10
    const prunedFloor = 183_671
    const baseTs = headTs - 500_000
    mockGetBlock.mockImplementation(async (h: number | string) => {
      if (h === 'latest') return { number: 300_000, timestamp: headTs }
      const n = Number(h)
      if (n < prunedFloor) {
        throw new Error(`block ${n} was pruned; first retained block is ${prunedFloor} (genesis remains available)`)
      }
      return { number: n, timestamp: Math.round(baseTs + ((n - prunedFloor) * 500_000) / (300_000 - prunedFloor)) }
    })

    await expect(
      blocks.lookupBlock(baseTs - 100_000, { chain: 'zero' as any, allowedTimeRange: 0 })
    ).rejects.toThrow(/before the earliest available block 184671/)
  })

  test('fails fast on null provider and caches stale-head errors without 3x retry storms', async () => {
    const blocks = loadBlocks()
    mockProviderNull = true
    await expect(blocks.getBlock('solana' as any, 1_750_000_000)).rejects.toThrow(/No RPC provider available/)
    expect(mockGetBlock).not.toHaveBeenCalled()

    // Stalled chain (2 days behind) should fail on 1st attempt and stay cached for subsequent calls
    mockProviderNull = false
    const staleTs = Math.floor(Date.now() / 1000) - 48 * 60 * 60
    mockGetBlock.mockResolvedValue({ number: 1000, timestamp: staleTs })
    await expect(blocks.getBlock('zilliqa' as any, Math.floor(Date.now() / 1000) - 600)).rejects.toThrow(/minutes behind/)
    expect(mockGetBlock).toHaveBeenCalledTimes(1)

    await expect(blocks.getBlock('zilliqa' as any, Math.floor(Date.now() / 1000) - 700)).rejects.toThrow(/minutes behind/)
    expect(mockGetBlock).toHaveBeenCalledTimes(1)
  })

  test('a head a few hours behind is asked for again, another rpc may be fine', async () => {
    const blocks = loadBlocks()
    const now = Math.floor(Date.now() / 1000)
    mockGetBlock
      .mockResolvedValueOnce({ number: 1000, timestamp: now - 200 * 60 })
      .mockImplementation(async (h: number | string) => {
        const number = h === 'latest' ? 2000 : Number(h)
        return { number, timestamp: now - 10 - (2000 - number) * 2 }
      })
    const block = await blocks.getBlock('zilliqa' as any, now - 600)
    expect(Math.abs(block.timestamp - (now - 600))).toBeLessThan(3600)
  })

  test('up to an hour before the first block returns it, an exact lookup and anything earlier fail', async () => {
    const blocks = loadBlocks()
    mockGetBlock.mockImplementation(async (h: number | string) => {
      const n = h === 'latest' ? 4_000_000 : Number(h)
      return { number: n, timestamp: 1_700_000_000 + Math.round((n - 1) * (Math.floor(Date.now() / 1000) - 10 - 1_700_000_000) / 3_999_999) }
    })
    const launch = 1_700_000_000
    const early = await blocks.lookupBlock(launch - 1000, { chain: 'testchain' as any })
    expect(early.block).toBeLessThanOrEqual(100)
    await expect(blocks.lookupBlock(launch - 3700, { chain: 'testchain' as any })).rejects.toThrow(/before the earliest available block/)
    await expect(blocks.lookupBlock(launch - 1, { chain: 'testchain' as any, allowedTimeRange: 0 })).rejects.toThrow(/before the earliest available block/)
  })

  test('recovers cleanly when a pruned node horizon is above a static checkpoint', async () => {
    const blocks = loadBlocks()
    const headTs = Math.floor(Date.now() / 1000) - 10
    const prunedFloor = 250_000 // above all MOCK_CHECKPOINTS for testchain (max 200_000)
    mockGetBlock.mockImplementation(async (h: number | string) => {
      if (h === 'latest') return { number: 300_000, timestamp: headTs }
      const n = Number(h)
      if (n < prunedFloor) throw new Error(`pruned history unavailable: requested ${n}, earliest available ${prunedFloor}`)
      return { number: n, timestamp: headTs - (300_000 - n) * 2 }
    })

    // Timestamp falls inside MOCK_CHECKPOINTS (1_703_888_000), but the node is pruned above 250_000.
    // Must cleanly report before-earliest-block at the pruned horizon rather than looping 30 calls.
    await expect(
      blocks.lookupBlock(1_703_888_000, { chain: 'testchain' as any, allowedTimeRange: 60 })
    ).rejects.toThrow(/before the earliest available block 251000/)
    expect(mockGetBlock.mock.calls.length).toBeLessThan(10)
  })

  test('dedupes concurrent getTimestamp calls for the same chain and height', async () => {
    const blocks = loadBlocks()
    let release!: (v: any) => void
    mockGetBlock.mockImplementation(() => new Promise(resolve => { release = resolve }))

    const p1 = blocks.getTimestamp(12345, 'testchain' as any)
    const p2 = blocks.getTimestamp(12345, 'testchain' as any)
    await new Promise(r => setTimeout(r, 10))
    release({ number: 12345, timestamp: 1_750_000_000 })

    expect(await Promise.all([p1, p2])).toEqual([1_750_000_000, 1_750_000_000])
    expect(mockGetBlock).toHaveBeenCalledTimes(1)
  })
})

export { }
