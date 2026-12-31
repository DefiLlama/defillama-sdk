// block lookups on algorand go through the indexer client in ../chains/algorand, no network
const head = 68_000_000
const headTs = Math.floor(Date.now() / 1000) - 10
const tsOf = (round: number) => headTs - 3 * (head - round)

let mockAnswer: (path: string) => string

jest.mock('../chains/rpc', () => ({
  ...jest.requireActual('../chains/rpc'),
  httpGet: async (_urls: string[], { path }: { path: string }) => ({ status: 200, data: mockAnswer(path) }),
}))
jest.mock('./cache', () => ({
  ...jest.requireActual('./cache'),
  getTempLocalCache: () => ({ data: {}, saveCacheFile: () => { } }),
}))

function loadBlocks(): typeof import('./blocks') {
  let mod: any
  jest.isolateModules(() => { mod = require('./blocks') })
  return mod
}

function indexer(path: string) {
  if (path === '/health') return JSON.stringify({ round: head })
  const round = Number(path.match(/^\/v2\/blocks\/(\d+)$/)![1])
  return JSON.stringify({ round, timestamp: tsOf(round) })
}

describe('algorand block lookups', () => {
  beforeEach(() => {
    delete process.env.BLOCK_SERVICE_URL
    delete process.env.SDK_BLOCK_SERVICE_URL
    delete process.env.LLAMA_SDK_BLOCK_SERVICE_URL
    mockAnswer = indexer
  })

  test('latest block, block timestamp and lookup by timestamp', async () => {
    const blocks = loadBlocks()
    expect(await blocks.getLatestBlock('algorand')).toEqual({ number: head, block: head, timestamp: headTs })
    expect(await blocks.getTimestamp(30_000_000, 'algorand')).toBe(tsOf(30_000_000))
    const round = 50_000_000
    expect((await blocks.lookupBlock(tsOf(round) + 1, { chain: 'algorand', allowedTimeRange: 0 })).block).toBe(round)
  })

  test('a page that is not JSON is an error, not a block without a number', async () => {
    mockAnswer = () => '<!DOCTYPE html><title>This domain may be for sale</title>'
    const blocks = loadBlocks()
    await expect(blocks.getTimestamp(30_000_000, 'algorand')).rejects.toThrow()
    await expect(blocks.getLatestBlock('algorand')).rejects.toBeDefined()
  })
})

export { }
