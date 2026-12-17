// lookupBlock with allowedTimeRange: 0 against synthetic chains, no network
type FakeChain = { head: number, ts: (n: number) => number }

let mockChain: FakeChain
let mockRequests: (number | string)[] = []

jest.mock('../general', () => ({
  getProvider: () => ({
    getBlock: async (height: number | string) => {
      mockRequests.push(height)
      const n = height === 'latest' ? mockChain.head : Number(height)
      if (!(n >= 0) || n > mockChain.head) return null
      return { number: n, timestamp: mockChain.ts(n) }
    },
  }),
}))
jest.mock('./cache', () => ({
  ...jest.requireActual('./cache'),
  getTempLocalCache: () => ({ data: {}, saveCacheFile: () => { } }),
}))

const now = Math.floor(Date.now() / 1000)
const headTs = now - 10

// every module load starts with an empty block cache, head cache and block time cache
function loadBlocks(): typeof import('./blocks') {
  let mod: any
  jest.isolateModules(() => { mod = require('./blocks') })
  return mod
}

const look = (blocks: typeof import('./blocks'), T: number, options = {}) => blocks.lookupBlock(T, { chain: 'ethereum', ...options })
const lookExact = (blocks: typeof import('./blocks'), T: number) => look(blocks, T, { allowedTimeRange: 0 })

// arbitrum-like: 4 blocks share every second
const sharedTimestamps: FakeChain = { head: 400_000_000, ts: n => headTs - Math.floor((400_000_000 - n) / 4) }
// polygon-like: one block every 2 seconds, so most timestamps fall between blocks
const twoSecondBlocks: FakeChain = { head: 80_000_000, ts: n => headTs - 2 * (80_000_000 - n) }
// irregular gaps of 0 to 5 seconds near the head, 2 second blocks before that
const irregular: FakeChain = (() => {
  const head = 30_000_000, span = 200_000
  const stamps = new Array<number>(span + 1)
  let seed = 7, t = headTs
  stamps[span] = t
  for (let i = span - 1; i >= 0; i--) {
    seed = (seed * 1103515245 + 12345) % 2147483648
    t -= [0, 0, 1, 2, 3, 5][seed % 6]
    stamps[i] = t
  }
  const first = head - span
  return { head, ts: n => n >= first ? stamps[n - first] : stamps[0] - 2 * (first - n) }
})()

// expected answer, by bisection over the whole chain
function lastAtOrBefore(chain: FakeChain, T: number) {
  let lo = 0, hi = chain.head
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (chain.ts(mid) <= T) lo = mid
    else hi = mid - 1
  }
  return lo
}

const targets = [
  headTs - 86400 + 1,
  headTs - 17 * 3600 - 7,
  headTs - 5 * 3600 + 13,
  headTs - 1800,
  headTs - 61,
  headTs - 200, // within 5 minutes of the head
]

const chains: [string, FakeChain][] = [['sharedTimestamps', sharedTimestamps], ['twoSecondBlocks', twoSecondBlocks], ['irregular', irregular]]

describe('lookupBlock with allowedTimeRange 0', () => {
  beforeEach(() => {
    delete process.env.BLOCK_SERVICE_URL
    delete process.env.SDK_BLOCK_SERVICE_URL
    delete process.env.LLAMA_SDK_BLOCK_SERVICE_URL
    mockRequests = []
  })

  test.each(chains)('%s: returns the last block at or before the timestamp', async (_name, chain) => {
    mockChain = chain
    for (const T of targets) {
      const block = await lookExact(loadBlocks(), T)
      expect(block.block).toBe(lastAtOrBefore(chain, T))
      expect(block.timestamp).toBe(chain.ts(block.block))
      expect(chain.ts(block.block + 1)).toBeGreaterThan(T)
    }
  })

  test.each(chains)('%s: same block whatever was looked up before', async (_name, chain) => {
    mockChain = chain
    const run = async (order: number[], prefill = false) => {
      const blocks = loadBlocks()
      if (prefill) for (const T of order) await look(blocks, T)
      const found: Record<number, number> = {}
      for (const T of order) found[T] = (await lookExact(blocks, T)).block
      return targets.map(T => found[T])
    }
    const expected = targets.map(T => lastAtOrBefore(chain, T))
    expect(await run(targets)).toEqual(expected)
    expect(await run([...targets].reverse())).toEqual(expected)
    expect(await run(targets, true)).toEqual(expected) // cache filled by default lookups first
  })

  test.each(chains)('%s: a repeated lookup is answered from the cache', async (_name, chain) => {
    mockChain = chain
    const blocks = loadBlocks()
    const first = await lookExact(blocks, targets[0])
    mockRequests = []
    expect((await lookExact(blocks, targets[0])).block).toBe(first.block)
    expect(mockRequests).toEqual([])
  })

  // recorded on master before this change, heights relative to the head
  test.each([
    ['sharedTimestamps', sharedTimestamps, [-345596, -244828, -71948, -7200, 0, 0], ['latest', -10000, -352308, -345596, -338884, -244828, -71948, -7200]],
    ['twoSecondBlocks', twoSecondBlocks, [-43199, -30603, -8993, -900, 0, 0], ['latest', -10000, -43863, -43199, -42535, -30603, -8993, -900]],
    ['irregular', irregular, [-64302, -45519, -13317, -1329, 0, 0], ['latest', -10000, -64891, -63815, -62739, -64302, -45519, -13317, -1329]],
  ] as [string, FakeChain, number[], (number | string)[]][])('%s: default lookups keep their blocks and requests', async (_name, chain, blocks, requests) => {
    mockChain = chain
    const mod = loadBlocks()
    const found = []
    for (const T of targets) found.push((await look(mod, T)).block - chain.head)
    expect(found).toEqual(blocks)
    expect(mockRequests.map(r => r === 'latest' ? r : (r as number) - chain.head)).toEqual(requests)
  })

  test('a shorter allowedTimeRange does not return a head that is further from the timestamp', async () => {
    mockChain = twoSecondBlocks
    const block = await look(loadBlocks(), headTs - 200, { allowedTimeRange: 60 })
    expect(Math.abs(block.timestamp - (headTs - 200))).toBeLessThanOrEqual(60)
  })

  test('a cached head that is not after the timestamp is fetched again', async () => {
    const chain = { head: 80_000_000, ts: (n: number) => headTs - 50 - 2 * (80_000_000 - n) }
    mockChain = chain
    const blocks = loadBlocks()
    await blocks.getLatestBlock('ethereum') // caches the head at headTs - 50
    chain.head += 25 // the chain moves on to headTs
    const T = headTs - 20
    expect((await lookExact(blocks, T)).block).toBe(lastAtOrBefore(chain, T))
  })

  test.each([
    ['while the head is not after the timestamp, a later block can still be at or before it', headTs + 5, /not after the requested timestamp/],
    ['a timestamp before the first available block instead of returning a later block', twoSecondBlocks.ts(100) - 10, /before the earliest available block/], // the floor is block 100
  ] as [string, number, RegExp][])('rejects %s', async (_name, T, error) => {
    mockChain = twoSecondBlocks
    await expect(lookExact(loadBlocks(), T)).rejects.toThrow(error)
  })
})
