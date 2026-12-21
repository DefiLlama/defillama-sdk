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
