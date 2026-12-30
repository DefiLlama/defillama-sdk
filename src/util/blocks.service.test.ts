// which block-service errors skip one chain and which pause the service for every chain, no external network
import http from 'http'
import { AddressInfo } from 'net'

const head = 80_000_000
const headTs = Math.floor(Date.now() / 1000) - 10
const minute = 60_000

jest.mock('../general', () => ({
  getProvider: () => ({
    getBlock: async (height: number | string) => {
      const n = height === 'latest' ? head : Number(height)
      return { number: n, timestamp: headTs - 2 * (head - n) }
    },
  }),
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

type Answer = [status: number, body: string]
const json = (body: any) => JSON.stringify(body)
const found = (timestamp: number): Answer => [200, json({ block: 123, timestamp })]

let answer: (chain: string, timestamp: number) => Answer
let asked: string[] = []
const server = http.createServer((req, res) => {
  const [, , chain, timestamp] = req.url!.split('/')
  asked.push(chain)
  const [status, body] = answer(chain, Number(timestamp))
  res.writeHead(status, { 'content-type': body.startsWith('{') ? 'application/json' : 'text/plain' })
  res.end(body)
})

describe('block-service errors', () => {
  let blocks: typeof import('./blocks')
  let target = headTs - 5_000_000
  // a new timestamp each time, far from the others, so nothing is answered from the cache
  const look = (chain: string) => blocks.lookupBlock(target -= 1_000_000, { chain })

  beforeAll(() => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)))
  afterAll(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  beforeEach(() => {
    process.env.BLOCK_SERVICE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    asked = []
    blocks = loadBlocks()
  })
  afterEach(() => {
    delete process.env.BLOCK_SERVICE_URL
    jest.restoreAllMocks()
  })

  function skipTime(ms: number) {
    const now = Date.now() + ms
    jest.spyOn(Date, 'now').mockImplementation(() => now)
  }

  test('a chain the service does not know is skipped for an hour, other chains are not', async () => {
    answer = (chain, timestamp) => chain === 'newchain' ? [404, json({ error: 'Unknown chain newchain' })] : found(timestamp)
    for (let i = 0; i < 4; i++) await look('newchain')
    expect(asked).toEqual(['newchain'])
    expect((await look('ethereum')).block).toBe(123)

    skipTime(61 * minute)
    asked = []
    await look('newchain')
    expect(asked).toEqual(['newchain'])
  })

  test('a 404 from a proxy pauses the service like any other failure, not each chain for an hour', async () => {
    answer = () => [404, '404 page not found\n']
    for (const chain of ['ethereum', 'bsc', 'polygon', 'arbitrum']) await look(chain)
    expect(asked).toEqual(['ethereum', 'bsc', 'polygon'])

    answer = (_chain, timestamp) => found(timestamp)
    skipTime(6 * minute)
    for (const chain of ['ethereum', 'bsc', 'polygon', 'arbitrum']) expect((await look(chain)).block).toBe(123)
  })

  test('a rejected timestamp neither skips the chain nor pauses the service', async () => {
    answer = () => [400, json({ error: 'Timestamp 1100000000 is before 2009' })]
    for (let i = 0; i < 4; i++) await look('ethereum')
    expect(asked).toHaveLength(4)
  })

  test('concurrent lookups in the same 60s bucket share one block-service request', async () => {
    const bucket = Math.floor((headTs - 20_000) / 60) * 60
    answer = (_chain, ts) => found(ts)
    const [a, b, c] = await Promise.all([
      blocks.lookupBlock(bucket + 5, { chain: 'ethereum' }),
      blocks.lookupBlock(bucket + 25, { chain: 'ethereum' }),
      blocks.lookupBlock(bucket + 55, { chain: 'ethereum' }),
    ])
    expect(asked).toEqual(['ethereum'])
    expect(a.block).toBe(123)
    expect(b.block).toBe(123)
    expect(c.block).toBe(123)
  })

  test('accepts a valid block-service answer across a >1h chain halt without counting it as a failure', async () => {
    const ts = headTs - 20_000
    // Chain halted 2 hours before ts: block-service returns the exact last block before the halt
    answer = () => [200, json({ block: 999, timestamp: ts - 7200 })]
    const res = await blocks.lookupBlock(ts, { chain: 'taiko' })
    expect(res.block).toBe(999)
    expect(asked).toEqual(['taiko'])
  })
})
