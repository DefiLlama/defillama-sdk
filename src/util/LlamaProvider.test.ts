import axios from 'axios'
import { getProvider } from './LlamaProvider'

jest.mock('axios', () => ({ post: jest.fn() }))

const post = axios.post as jest.Mock

const GOOD = 'https://good.example'
const BAD = 'https://bad.example'
const TARGET = '0x0000000000000000000000000000000000000001'
const RESULT = '0x0000000000000000000000000000000000000000000000000000000000000020'

// responses keyed by rpc url; a function so each test can shape the bad node differently
let badResponse: () => any

beforeAll(() => {
  process.env.SKIP_RPC_CHECK = 'true' // the health check would also hit axios, keep the test to the request path
  process.env.RPC_NO_PLAYING_AROUND = 'true' // keep the first rpc first, so the bad node is always tried before the good one
  process.env.TESTBADRPC_RPC = `${BAD},${GOOD}`
})

// some tests change these, put them back even when one fails
afterEach(() => {
  process.env.SKIP_RPC_CHECK = 'true'
  process.env.RPC_NO_PLAYING_AROUND = 'true'
})

beforeEach(() => {
  jest.clearAllMocks()
  post.mockImplementation(async (url: string) => {
    if (url === GOOD) return { data: { jsonrpc: '2.0', id: 1, result: RESULT } }
    return badResponse()
  })
})

const provider = () => getProvider('testbadrpc' as any) as any

test.each([
  { name: 'HTML page with HTTP 200', data: '<!DOCTYPE html><html><body>EOSIO Block Producer</body></html>' },
  { name: 'empty body', data: '' },
  { name: 'JSON without result', data: { jsonrpc: '2.0', id: 1 } },
  { name: 'null result', data: { jsonrpc: '2.0', id: 1, result: null } },
])('eth_call moves on to the next rpc when a node answers with $name', async ({ data }) => {
  badResponse = () => ({ data })
  const out = await provider().call({ to: TARGET, data: '0x' })
  expect(out).toBe(RESULT)
  expect(post).toHaveBeenCalledTimes(2)
  expect(post.mock.calls[0][0]).toBe(BAD)
  expect(post.mock.calls[1][0]).toBe(GOOD)
})

test('eth_call still surfaces a JSON-RPC error instead of returning undefined', async () => {
  badResponse = () => ({ data: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'execution reverted' } } })
  post.mockImplementation(async () => badResponse())
  await expect(provider().call({ to: TARGET, data: '0x' })).rejects.toMatchObject({ llamaRPCError: true })
})

test('health check drops a node whose eth_blockNumber answers with HTML', async () => {
  process.env.SKIP_RPC_CHECK = ''
  process.env.TESTBADRPC2_RPC = `${BAD},${GOOD}`
  post.mockImplementation(async (url: string, body: any) => {
    if (url === GOOD) return { data: { jsonrpc: '2.0', id: 1, result: body.method === 'eth_blockNumber' ? '0x100' : RESULT } }
    return { data: '<!DOCTYPE html><html></html>' }
  })
  const p = getProvider('testbadrpc2' as any) as any
  await p._isReady
  process.env.SKIP_RPC_CHECK = 'true'
  expect(p.rpcs.map((i: any) => i.url)).toEqual([GOOD])
})

test.each(['execution reverted', 'out of gas'])('a single rpc returning %s still falls over to the next rpc', async (errMsg) => {
  badResponse = () => ({ data: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: errMsg } } })
  const out = await provider().call({ to: TARGET, data: '0x' })
  expect(out).toBe(RESULT)
  expect(post).toHaveBeenCalledTimes(2)
  expect(post.mock.calls[0][0]).toBe(BAD)
  expect(post.mock.calls[1][0]).toBe(GOOD)
})

test('two rpcs confirming execution reverted fails fast without trying a third rpc, whereas out of gas keeps trying', async () => {
  const RPC1 = 'https://rev1.example'
  const RPC2 = 'https://rev2.example'
  const RPC3 = 'https://rev3.example'
  process.env.TESTREVERTQUORUM_RPC = `${RPC1},${RPC2},${RPC3}`
  const p = getProvider('testrevertquorum' as any) as any

  post.mockImplementation(async () => ({ data: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'execution reverted' } } }))
  await expect(p.call({ to: TARGET, data: '0x' })).rejects.toMatchObject({ llamaRPCError: true })
  expect(post).toHaveBeenCalledTimes(2)

  jest.clearAllMocks()
  post.mockImplementation(async () => ({ data: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'out of gas' } } }))
  await expect(p.call({ to: TARGET, data: '0x' })).rejects.toMatchObject({ llamaRPCError: true })
  expect(post).toHaveBeenCalledTimes(3)
})

test('startup health check retries once before removing an rpc', async () => {
  process.env.SKIP_RPC_CHECK = ''
  const FLAKY = 'https://flaky-startup.example'
  process.env.TESTSTARTUPRETRY_RPC = `${FLAKY},${GOOD}`
  let flakyCalls = 0
  post.mockImplementation(async (url: string) => {
    if (url === FLAKY && ++flakyCalls === 1) throw new Error('timeout of 8000ms exceeded')
    return { data: { jsonrpc: '2.0', id: 1, result: '0x100' } }
  })
  const p = getProvider('teststartupretry' as any) as any
  await p._isReady
  process.env.SKIP_RPC_CHECK = 'true'
  expect(flakyCalls).toBe(2)
  expect(p.rpcs.map((i: any) => i.url)).toEqual([FLAKY, GOOD])
})

// bitkub and dexalot in production: one or two public rpcs, both miss the check now and then, and the run died with
// "No RPCs available" although the rpc answered the next request
test('a health check that every rpc misses keeps the configured rpcs instead of leaving the chain without any', async () => {
  process.env.SKIP_RPC_CHECK = ''
  const ONLY = 'https://only-rpc.example'
  process.env.TESTSTARTUPOUTAGE_RPC = ONLY
  let healthy = false
  post.mockImplementation(async (_url: string, body: any) => {
    if (!healthy) throw new Error('timeout of 8000ms exceeded')
    return { data: { jsonrpc: '2.0', id: 1, result: body.method === 'eth_blockNumber' ? '0x100' : RESULT } }
  })
  const p = getProvider('teststartupoutage' as any) as any
  await p._isReady
  process.env.SKIP_RPC_CHECK = 'true'
  expect(p.rpcs.map((i: any) => i.url)).toEqual([ONLY])

  healthy = true
  await expect(p.call({ to: TARGET, data: '0x' })).resolves.toBe(RESULT)
})

test('out-of-sync archival rpc is removed and not restored', async () => {
  process.env.SKIP_RPC_CHECK = ''
  const H1 = 'https://healthy1.example'
  const H2 = 'https://healthy2.example'
  const H3 = 'https://healthy3.example'
  const STALE_ARCHIVAL = 'https://stale-archival.example'
  process.env.TESTSTALEARCHIVAL_RPC = `${H1},${H2},${H3}`
  process.env.TESTSTALEARCHIVAL_ARCHIVAL_RPC = STALE_ARCHIVAL
  post.mockImplementation(async (url: string) => {
    const block = url === STALE_ARCHIVAL ? '0x100' : '0x20000'
    return { data: { jsonrpc: '2.0', id: 1, result: block } }
  })
  const p = getProvider('teststalearchival' as any) as any
  await p._isReady
  process.env.SKIP_RPC_CHECK = 'true'
  expect(p.rpcs.map((i: any) => i.url)).toEqual([H1, H2, H3])
  expect(p.archivalRPCs).toEqual([])
})

test('a request gets a hard deadline on top of the idle-socket timeout', async () => {
  badResponse = () => ({ data: { jsonrpc: '2.0', id: 1, result: RESULT } })
  await provider().call({ to: TARGET, data: '0x' })
  const options = post.mock.calls[0][2]
  expect(options.timeout).toBe(30000)
  expect(options.signal).toBeInstanceOf(AbortSignal)
  expect(options.signal.aborted).toBe(false)
})

test('deprioritizes public thirdweb RPCs behind healthy RPCs even on 2-RPC chains', async () => {
  process.env.RPC_NO_PLAYING_AROUND = ''
  const THIRDWEB = 'https://82.rpc.thirdweb.com'
  const HEALTHY = 'https://rpc.meter.example'
  process.env.TESTTHIRDWEB_RPC = `${HEALTHY},${THIRDWEB}`
  const p = getProvider('testthirdweb' as any) as any
  jest.clearAllMocks()
  post.mockImplementation(async (url: string) => {
    if (url === HEALTHY) return { data: { jsonrpc: '2.0', id: 1, result: RESULT } }
    throw new Error('429 rate limited')
  })
  const out = await p.call({ to: TARGET, data: '0x01' })
  expect(out).toBe(RESULT)
  expect(post).toHaveBeenCalledTimes(1)
  expect(post.mock.calls[0][0]).toBe(HEALTHY)
})

test('a keyed thirdweb endpoint listed first is not treated as a public one', async () => {
  const prevNoPlay = process.env.RPC_NO_PLAYING_AROUND
  process.env.RPC_NO_PLAYING_AROUND = ''
  const KEYED = 'https://1.rpc.thirdweb.com/myClientId'
  const PUBLIC = 'https://public-rpc.example'
  process.env.TESTTHIRDWEBKEYED_RPC = `${KEYED},${PUBLIC}`
  const p = getProvider('testthirdwebkeyed' as any) as any
  jest.clearAllMocks()
  post.mockImplementation(async () => ({ data: { jsonrpc: '2.0', id: 1, result: [] } }))
  // getLogs always starts with the first configured rpc
  await p.getLogs({ address: TARGET, topics: [], fromBlock: 1, toBlock: 2 })
  process.env.RPC_NO_PLAYING_AROUND = prevNoPlay
  expect(post).toHaveBeenCalledTimes(1)
  expect(post.mock.calls[0][0]).toBe(KEYED)
})

test('an unchecked reserve RPC is never tried before the only verified RPC', async () => {
  process.env.SKIP_RPC_CHECK = ''
  const prevNoPlay = process.env.RPC_NO_PLAYING_AROUND
  process.env.RPC_NO_PLAYING_AROUND = ''
  const urls = Array.from({ length: 10 }, (_, i) => `https://only-primary-verified-${i}.example`)
  process.env.TESTRESERVEAFTERPRIMARY_RPC = urls.join(',')
  jest.clearAllMocks()
  // only the primary passes the health check: the other sampled rpcs are dropped, five stay in reserve unchecked
  post.mockImplementation(async (url: string) => {
    if (url !== urls[0]) throw new Error('connect ECONNREFUSED')
    return { data: { jsonrpc: '2.0', id: 1, result: '0x100' } }
  })
  const p = getProvider('testreserveafterprimary' as any) as any
  await p._isReady
  process.env.SKIP_RPC_CHECK = 'true'
  expect(p.rpcs.map((i: any) => i.url)).toEqual([urls[0]])
  expect(p.reserveRpcs).toHaveLength(5)

  jest.clearAllMocks()
  post.mockImplementation(async () => ({ data: { jsonrpc: '2.0', id: 1, result: RESULT } }))
  for (let i = 0; i < 20; i++) {
    await p.call({ to: TARGET, data: `0x01${i.toString(16).padStart(2, '0')}` })
  }
  process.env.RPC_NO_PLAYING_AROUND = prevNoPlay
  expect(post).toHaveBeenCalledTimes(20)
  for (const [calledUrl] of post.mock.calls) expect(calledUrl).toBe(urls[0])
})

test('startup health check samples at most 5 regular RPCs and keeps the rest in reserve', async () => {
  process.env.SKIP_RPC_CHECK = ''
  const urls = Array.from({ length: 10 }, (_, i) => `https://sample-rpc-${i}.example`)
  process.env.TESTHEALTHSAMPLE_RPC = urls.join(',')
  jest.clearAllMocks()
  post.mockImplementation(async () => ({ data: { jsonrpc: '2.0', id: 1, result: '0x100' } }))
  const p = getProvider('testhealthsample' as any) as any
  await p._isReady
  process.env.SKIP_RPC_CHECK = 'true'
  expect(post).toHaveBeenCalledTimes(5)
  expect(p.rpcs).toHaveLength(5)
  expect(p.reserveRpcs).toHaveLength(5)
})

test('dedupes identical concurrent in-flight eth_call requests', async () => {
  let resolveCall!: (v: any) => void
  post.mockImplementation(() => new Promise(resolve => { resolveCall = resolve }))
  const p = provider()
  const p1 = p.call({ to: TARGET, data: '0xdeadbeef' })
  const p2 = p.call({ to: TARGET, data: '0xdeadbeef' })
  // Let _isReady settle and the first call reach axios.post
  await new Promise(r => setTimeout(r, 10))
  resolveCall({ data: { jsonrpc: '2.0', id: 1, result: RESULT } })
  const [r1, r2] = await Promise.all([p1, p2])
  expect(r1).toBe(RESULT)
  expect(r2).toBe(RESULT)
  expect(post).toHaveBeenCalledTimes(1)
})

test('does not throw when deduping a call or getBalance with a bigint blockTag', async () => {
  const p = provider()
  post.mockResolvedValue({ data: { jsonrpc: '2.0', id: 1, result: RESULT } })
  const out = await p.call({ to: TARGET, data: '0x1234', blockTag: BigInt(19_000_000) as any })
  expect(out).toBe(RESULT)
})

test('unchecked reserve RPCs are not shuffled ahead of verified RPCs for normal calls', async () => {
  process.env.SKIP_RPC_CHECK = ''
  process.env.RPC_NO_PLAYING_AROUND = ''
  const urls = Array.from({ length: 10 }, (_, i) => `https://verified-vs-reserve-${i}.example`)
  process.env.TESTRESERVEORDER_RPC = urls.join(',')
  jest.clearAllMocks()
  post.mockImplementation(async () => ({ data: { jsonrpc: '2.0', id: 1, result: '0x100' } }))
  const p = getProvider('testreserveorder' as any) as any
  await p._isReady
  process.env.SKIP_RPC_CHECK = 'true'

  const reserveSet = new Set(p.reserveRpcs.map((r: any) => r.url))
  expect(reserveSet.size).toBe(5)

  jest.clearAllMocks()
  post.mockImplementation(async () => ({ data: { jsonrpc: '2.0', id: 1, result: RESULT } }))
  for (let i = 0; i < 20; i++) {
    await p.call({ to: TARGET, data: `0x00${i.toString(16).padStart(2, '0')}` })
  }
  // None of the 20 normal calls should have hit an unchecked reserve RPC when verified RPCs succeed.
  for (const [calledUrl] of post.mock.calls) {
    expect(reserveSet.has(calledUrl)).toBe(false)
  }
})

const okResponse = { data: { jsonrpc: '2.0', id: 1, result: RESULT } }
const firstUrls = async (p: any, calls: number) => {
  const first: string[] = []
  for (let i = 0; i < calls; i++) {
    post.mockClear()
    await p.call({ to: TARGET, data: `0x01${i.toString(16).padStart(2, '0')}` })
    first.push(post.mock.calls[0][0])
  }
  return new Set(first)
}

test('the only verified RPC goes before unchecked reserves and cooling RPCs', async () => {
  process.env.RPC_NO_PLAYING_AROUND = ''
  const [primary, other] = ['https://only-verified.example', 'https://other.example']
  process.env.TESTONEVERIFIED_RPC = `${primary},${other}`
  const p = getProvider('testoneverified' as any) as any
  await p._isReady
  const [verified, second] = p.rpcs
  post.mockResolvedValue(okResponse)

  p.rpcs = [verified]
  p.reserveRpcs = [second]
  expect(await firstUrls(p, 5)).toEqual(new Set([primary]))

  p.rpcs = [verified, second]
  p.reserveRpcs = []
  for (let i = 0; i < 5; i++) {
    p.rpcCooldownUntil[other] = Date.now() + 60_000
    expect(await firstUrls(p, 1)).toEqual(new Set([primary]))
  }

  // a healthy verified RPC still takes the first call, to spread the load
  p.rpcCooldownUntil = {}
  expect(await firstUrls(p, 5)).toEqual(new Set([other]))
})

test.each([
  { message: 'rate limit exceeded', coolsDown: true },
  { message: 'daily request limit exceeded', coolsDown: true },
  { message: 'Your app has exceeded its capacity', code: 429, coolsDown: true },
  { message: 'execution reverted: rate limit exceeded', coolsDown: false },
  { message: 'insufficient funds: have 14290', coolsDown: false },
])('a JSON-RPC error "$message" cools the RPC down: $coolsDown', async ({ message, coolsDown, code = -32005 }) => {
  badResponse = () => ({ data: { jsonrpc: '2.0', id: 1, error: { code, message } } })
  const p = provider()
  p.rpcCooldownUntil = {}
  expect(await p.call({ to: TARGET, data: '0x02' })).toBe(RESULT)
  expect(BAD in p.rpcCooldownUntil).toBe(coolsDown)
})

test('BLACKLISTED_RPC_HOSTS and <CHAIN>_BLACKLISTED_RPC_HOSTS exclude matching regular and archival RPCs', async () => {
  process.env.BLACKLISTED_RPC_HOSTS = 'rpc.thirdweb.com,1rpc.io,api.onfinality.io/public'
  process.env.TESTBLACKLIST_BLACKLISTED_RPC_HOSTS = 'chain-bad.example'
  process.env.TESTBLACKLIST_RPC = [
    'https://1.rpc.thirdweb.com',
    'https://public.1rpc.io/eth',
    'https://eth.api.onfinality.io/public',
    'https://eth.api.onfinality.io/rpc?apikey=secret',
    'https://chain-bad.example/rpc',
    'https://good.example/rpc',
  ].join(',')
  process.env.TESTBLACKLIST_ARCHIVAL_RPC = 'https://archive.1rpc.io/eth,https://archive-good.example/rpc'
  try {
    const p = getProvider('testblacklist' as any) as any
    await p._isReady
    const allRegular = [...p.rpcs, ...p.reserveRpcs].map((r: any) => r.url)
    const allArchival = [...p.archivalRPCs, ...p.reserveArchivalRPCs].map((r: any) => r.url)
    expect(allRegular).toEqual([
      'https://eth.api.onfinality.io/rpc?apikey=secret',
      'https://good.example/rpc',
    ])
    expect(allArchival).toEqual(['https://archive-good.example/rpc'])
  } finally {
    delete process.env.BLACKLISTED_RPC_HOSTS
    delete process.env.TESTBLACKLIST_BLACKLISTED_RPC_HOSTS
    delete process.env.TESTBLACKLIST_RPC
    delete process.env.TESTBLACKLIST_ARCHIVAL_RPC
  }
})
