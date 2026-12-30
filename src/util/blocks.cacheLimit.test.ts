// the block cache keeps a limited number of blocks per chain, no network
const limit = 5_000
const head = 80_000_000
const headTs = Math.floor(Date.now() / 1000) - 10
const tsOf = (n: number) => headTs - 2 * (head - n)

let mockRequests: (number | string)[] = []
let mockCache: Record<string, Record<number, { number: number, timestamp: number }>> = {}

jest.mock('../general', () => ({
  getProvider: () => ({
    getBlock: async (height: number | string) => {
      mockRequests.push(height)
      const n = height === 'latest' ? head : Number(height)
      return { number: n, timestamp: tsOf(n) }
    },
  }),
}))
jest.mock('./cache', () => ({
  ...jest.requireActual('./cache'),
  getTempLocalCache: () => ({ data: mockCache, saveCacheFile: () => { } }),
}))

function loadBlocks(): typeof import('./blocks') {
  let mod: any
  jest.isolateModules(() => { mod = require('./blocks') })
  return mod
}

const cachedCount = (chain: string) => Object.keys(mockCache[chain]).length

describe('block cache limit', () => {
  beforeEach(() => {
    delete process.env.BLOCK_SERVICE_URL
    delete process.env.SDK_BLOCK_SERVICE_URL
    delete process.env.LLAMA_SDK_BLOCK_SERVICE_URL
    mockRequests = []
    mockCache = {}
  })

  test('keeps every block up to the limit', async () => {
    const { getTimestamp } = loadBlocks()
    for (let i = 0; i < limit; i++) await getTimestamp(head - i, 'ethereum')
    expect(cachedCount('ethereum')).toBe(limit)

    mockRequests = []
    expect(await getTimestamp(head, 'ethereum')).toBe(tsOf(head))
    expect(mockRequests).toEqual([])
  })

  test('drops the blocks added first, whatever their number, and only on that chain', async () => {
    const { getTimestamp } = loadBlocks()
    await getTimestamp(head, 'polygon')
    // newest block first, so dropping by block number would drop the wrong ones
    for (let i = 0; i < limit + 10; i++) await getTimestamp(head - i, 'ethereum')
    expect(cachedCount('ethereum')).toBe(limit)
    expect(cachedCount('polygon')).toBe(1)

    mockRequests = []
    await getTimestamp(head - limit - 9, 'ethereum') // added last
    await getTimestamp(head - 10, 'ethereum') // the oldest one still kept
    expect(mockRequests).toEqual([])
    expect(await getTimestamp(head - 9, 'ethereum')).toBe(tsOf(head - 9)) // dropped, so asked again
    expect(mockRequests).toEqual([head - 9])
  })

  test('cuts down a cache file that is over the limit before the first lookup', async () => {
    mockCache = { ethereum: {}, polygon: {} }
    for (let n = head - 3 * limit; n <= head; n++) mockCache.ethereum[n] = { number: n, timestamp: tsOf(n) }
    for (let n = head - limit + 1; n <= head; n++) mockCache.polygon[n] = { number: n, timestamp: tsOf(n) }
    const blocks = loadBlocks()

    const number = head - 100
    expect((await blocks.lookupBlock(tsOf(number), { chain: 'ethereum', allowedTimeRange: 0 })).block).toBe(number)
    expect(mockRequests).toEqual([]) // answered from the cache, so no block was added
    expect(cachedCount('ethereum')).toBe(limit)
    expect(mockCache.ethereum[head - limit + 1]).toBeDefined()
    expect(cachedCount('polygon')).toBe(limit) // exactly at the limit, nothing to drop

    await blocks.getTimestamp(head + 1, 'ethereum')
    expect(cachedCount('ethereum')).toBe(limit)
    expect(mockCache.ethereum[head + 1]).toBeDefined()
    expect(mockCache.ethereum[head - limit + 1]).toBeUndefined()
  })

  test('adding the same block twice to a full cache drops one block', async () => {
    const { getTimestamp } = loadBlocks()
    for (let i = 0; i < limit; i++) await getTimestamp(head - i, 'ethereum')

    mockRequests = []
    await Promise.all([getTimestamp(head + 1, 'ethereum'), getTimestamp(head + 1, 'ethereum')])
    expect(mockRequests).toEqual([head + 1]) // concurrent calls for the same block dedupe into one request
    expect(cachedCount('ethereum')).toBe(limit)
    expect(mockCache.ethereum[head]).toBeUndefined() // added first
    expect(mockCache.ethereum[head - 1]).toBeDefined()
  })

  test('exact lookups stay right while the cache is full', async () => {
    const blocks = loadBlocks()
    for (let i = 0; i < limit; i++) await blocks.getTimestamp(head - 7 * i, 'ethereum')
    for (let i = 1; i <= 50; i++) {
      const number = head - 100_003 * i
      const block = await blocks.lookupBlock(tsOf(number) + 1, { chain: 'ethereum', allowedTimeRange: 0 })
      expect(block.block).toBe(number)
    }
    expect(cachedCount('ethereum')).toBe(limit)
  })
})

export { }
