import axios from 'axios'
import { id, JsonRpcProvider, toBeHex, toQuantity } from 'ethers'
import { getLogs as getLogsV1 } from '.'
import { parseCache } from './cache'
import { getLogs as getIndexerLogs } from './indexer'
import { LlamaProvider, setProvider } from './LlamaProvider'
import { getLogs, GetLogsOptions } from './logs'
import { getR2JSONString, storeR2JSONString } from './r2'

jest.mock('../../build/providers.json', () => ({}), { virtual: true })
// Don't initialize the block module's filesystem cache or its exit handlers.
jest.mock('./blocks', () => ({ getBlockNumber: async () => 109 }))
jest.mock('fs', () => ({
  ...jest.requireActual('fs'),
  promises: { mkdir: jest.fn(), writeFile: jest.fn(), readFile: jest.fn().mockRejectedValue(new Error('miss')) },
}))
jest.mock('./r2', () => ({ getR2JSONString: jest.fn(), storeR2JSONString: jest.fn() }))
jest.mock('axios', () => {
  const client = Object.assign(jest.fn(), { get: jest.fn(), post: jest.fn(), create: () => client })
  return { __esModule: true, default: client, AxiosError: jest.requireActual('axios').AxiosError }
})
jest.mock('./env', () => {
  const env = jest.requireActual('./env')
  const config: Record<string, string> = {
    LLAMA_INDEXER_V2_ENDPOINT: 'https://indexer.example', LLAMA_INDEXER_V2_API_KEY: 'fixture',
    LLAMA_INDEXER_V4_ENDPOINT: '',
  }
  return { ...env, getEnvValue: (key: string, fallback?: string) => config[key] ?? env.getEnvValue(key, fallback) }
})

const a = 'https://a.example', b = 'https://b.example', c = 'https://c.example'
const target = '0x' + '11'.repeat(20)
const topic = id('Created()')
const query = { chain: 'ink', target, topic, fromBlock: 100, toBlock: 109, cacheInCloud: true, onlyArgs: false }
const first = {
  address: target, topics: [topic], data: '0x', removed: false, blockHash: id('block 100'),
  blockNumber: '0x64', transactionHash: id('first'), transactionIndex: '0x0', logIndex: '0x0',
}
const second = { ...first, blockNumber: '0x69', blockHash: id('block 105'), transactionHash: id('second') }
const firstLog = { ...first, blockNumber: 100, transactionIndex: 0, logIndex: 0, index: 0 }
const firstId = [100, first.transactionHash, 0]
const secondId = [105, second.transactionHash, 0]
const identities = (rows: any[]) => rows.map(row => [row.blockNumber, row.transactionHash, row.logIndex])
const attempt = (url: string, from = 90, to = 109, signature = topic) => [url, 'eth_getLogs', [{
  address: target, topics: [signature], fromBlock: toQuantity(from), toBlock: toQuantity(to),
}]]
const post = axios.post as jest.Mock
const upload = storeR2JSONString as jest.Mock
const attempts = () => post.mock.calls.filter(([, body]) => body.method !== 'eth_blockNumber')
  .map(([url, body]) => [url, body.method, body.params])

beforeEach(() => {
  jest.clearAllMocks()
  post.mockReset() // discard any unconsumed secondary envelope
  jest.spyOn(Math, 'random').mockReturnValue(0.999) // keep the shuffled tail in fixture order
  const cloud = new Map<string, string>()
  upload.mockImplementation((key, bytes) => cloud.set(key, bytes.toString('base64')))
  ;(getR2JSONString as jest.Mock).mockImplementation(key => cloud.get(key))
  ;(axios.get as jest.Mock).mockResolvedValue({ data: { syncStatus: [{ chain: 1, lastIndexedBlock: 100 }] } })
  jest.mocked(axios).mockResolvedValue({ data: { logs: [] } })
})
afterEach(() => { jest.restoreAllMocks() })

function serve(reply: (url: string, filter: any) => unknown, urls = [a, b, c], offline?: string) {
  post.mockImplementation(async (url, { method, params, id }) => {
    if (url === offline) throw new Error('offline')
    const result = method === 'eth_blockNumber' ? '0x6d' : reply(url, params[0])
    return { data: { jsonrpc: '2.0', id, result: structuredClone(result) } }
  })
  const provider = new LlamaProvider({
    chainName: query.chain, chainId: 57073, archivalRPCs: [],
    providers: urls.map(url => ({ url, provider: new JsonRpcProvider(url) })),
  })
  setProvider(query.chain, provider)
  return provider
}

async function checkFill(options: GetLogsOptions, expected: unknown[][], requests: unknown[][]) {
  const cold = identities(await getLogs(options))
  expect(upload).toHaveBeenCalledTimes(1)
  const { caches } = await parseCache(upload.mock.calls[0][1])
  expect(caches).toHaveLength(1)
  const written = identities(caches[0].logs)
  const coldCalls = post.mock.calls.length
  const warm = identities(await getLogs({ ...options, skipCacheRead: false }))
  expect(post).toHaveBeenCalledTimes(coldCalls)
  expect(upload).toHaveBeenCalledTimes(1)
  expect({ cold, written, warm }).toEqual({ cold: expected, written: expected, warm: expected })
  expect(attempts()).toEqual(requests)
}

test('recovers distinct indices including zero from the same transaction', async () => {
  serve(url => url === a ? [] : [first, { ...first, logIndex: '0x1' }])
  await checkFill(query, [firstId, [100, first.transactionHash, 1]], [attempt(a), attempt(b)])
})

test('entireLog overrides onlyArgs and processes the recovered event', async () => {
  serve(url => url === a ? [] : [first])
  const processor = jest.fn()
  await checkFill({ ...query, eventAbi: 'event Created()', onlyArgs: true, entireLog: true, processor },
    [firstId], [attempt(a), attempt(b)])
  expect(processor.mock.calls.map(([rows]) => rows[0].parsedLog.name)).toEqual(['Created', 'Created'])
})

test.each([true, false])('keeps initial onlyArgs=%s when the caller flips it immediately', async onlyArgs => {
  const signature = id('Seen(uint256)')
  const event = { topics: [signature], data: toBeHex(7, 32) }
  serve(url => url === a ? [] : [{ ...first, ...event }], [a, b])
  const options = { ...query, topic: signature, eventAbi: 'event Seen(uint256 value)', onlyArgs }
  const pending = getLogs(options)
  options.onlyArgs = !onlyArgs
  const rows = await pending
  expect({ calls: attempts(), rows }).toEqual({
    calls: (onlyArgs ? [a] : [a, b]).map(url => attempt(url, 90, 109, signature)),
    rows: onlyArgs ? [] : [{ ...firstLog, ...event, args: Object.assign([BigInt(7)], { value: BigInt(7) }) }],
  })
})

test('checks just the empty physical chunk beside a populated chunk on refresh', async () => {
  serve((url, filter) => filter.fromBlock === '0x69' ? [second] : url === a ? [] : [first])
  await checkFill({ ...query, skipCacheRead: true, maxBlockRange: 5 }, [firstId, secondId],
    [attempt(a, 100, 104), attempt(b, 100, 104), attempt(a, 105, 109)])
})

test('checks the narrowed physical filter after ordinary range errors', async () => {
  serve((url, filter) => {
    if (filter.fromBlock === '0x64' && filter.toBlock === '0x6d') throw new Error('block range too wide')
    return filter.fromBlock === '0x64' ? [first] : url === a ? [] : [second]
  }, [a, b])
  await checkFill({ ...query, maxBlockRange: 10 }, [firstId, secondId],
    [attempt(a, 100), attempt(b, 100), attempt(a, 100, 104), attempt(a, 105), attempt(b, 105)])
})

test('populated first response needs no check', async () => {
  serve(() => [first], [b, a])
  await checkFill(query, [firstId], [attempt(b)])
})

test.each([{ urls: [a] }, { urls: [a, 'https://A.example:443/#alias', b] }])(
  'no distinct surviving URL in $urls', async ({ urls }) => {
    jest.replaceProperty(process, 'env', { ...process.env, SKIP_RPC_CHECK: 'false' })
    serve(() => [], urls, b)
    await checkFill(query, [], [attempt(a)])
  })

test('skips aliases of earlier attempts but preserves distinct queries', async () => {
  const next = a + '/?archive=1'
  serve(url => {
    if (url === a) throw new Error('unavailable')
    return url === next ? [first] : []
  }, [a, b, a + '/#alias', next])
  await checkFill(query, [firstId], [attempt(a), attempt(b), attempt(next)])
})

test.each([6, 7])('first empty on attempt %i respects the seven-attempt limit', async position => {
  const urls = Array.from({ length: 8 }, (_, i) => `https://rpc${i}.example`)
  serve(url => {
    if (urls.indexOf(url) < position - 1) throw new Error('unavailable')
    return url === urls[position - 1] ? [] : [first]
  }, urls)
  await checkFill(query, position === 6 ? [firstId] : [], urls.slice(0, 7).map(url => attempt(url)))
})

test('only the optional request gets a finite deadline when ordinary timeouts are disabled', async () => {
  jest.replaceProperty(process, 'env', { ...process.env, LLAMA_PROVIDER_RPC_GET_LOGS_TIMEOUT: '0' })
  const provider = serve(url => url === a ? [] : [first], [a, b])
  await provider._isReady
  const deadline = jest.spyOn(AbortSignal, 'timeout')
  const until = Date.now() + 30_000
  provider.rpcCooldownUntil[b] = until
  await checkFill(query, [firstId], [attempt(a), attempt(b)])
  const [ordinary, optional] = post.mock.calls.filter(([, body]) => body.method === 'eth_getLogs')
  expect(ordinary[2].signal).toBeUndefined()
  expect(deadline.mock.calls).toEqual([[40_000]])
  expect(optional[2].timeout).toBe(30_000)
  expect(optional[2].signal).toBe(deadline.mock.results[0].value)
  expect(provider.rpcCooldownUntil[b]).toBe(until)
})

test.each([{ id: 2 }, { jsonrpc: '1.0' }, { error: { code: -32000, message: 'failed' } }])(
  'rejects a populated secondary envelope with %j', async invalid => {
    const provider = serve(() => [first])
    await provider._isReady
    post.mockResolvedValueOnce({ data: { jsonrpc: '2.0', id: 1, result: [] } })
      .mockResolvedValueOnce({ data: { jsonrpc: '2.0', id: 1, result: [first], ...invalid } })
    await checkFill(query, [], [attempt(a), attempt(b)])
  })

test.each([
  { name: 'empty', result: [] },
  { name: 'range failure', result: new Error('block range too wide') },
  { name: 'duplicate', result: [first, first] },
  { name: 'conflicting duplicate', result: [first, { ...first, data: '0xab' }] },
  ...Object.entries({
    removed: true, blockNumber: '0x6e', transactionIndex: '0x0junk', logIndex: '0x20000000000000',
    index: 1, blockHash: null, transactionHash: '0x12', data: '0x1',
    address: '0x' + '22'.repeat(20), topics: [id('Other()'), topic],
  }).map(([name, value]) => ({ name, result: [first, { ...second, [name]: value }] })),
])('keeps the empty fill after $name on B and never tries healthy C', async ({ result }) => {
  const provider = serve(url => {
    if (url === a) return []
    if (url === c) return [first]
    if (result instanceof Error) throw result
    return result
  })
  await checkFill(query, [], [attempt(a), attempt(b)])
  expect(provider.rpcCooldownUntil).toEqual({})
})

test('ordinary errors still fail over to a populated URL', async () => {
  serve(url => {
    if (url === a) throw new Error('unavailable')
    return [first]
  })
  await checkFill(query, [firstId], [attempt(a), attempt(b)])
})

test('ordinary exhaustion still rejects without writing', async () => {
  serve(() => { throw new Error('unavailable') })
  await expect(getLogs(query)).rejects.toMatchObject({ llamaRPCError: true })
  expect(attempts()).toEqual([attempt(a), attempt(b), attempt(c)])
  expect(upload).not.toHaveBeenCalled()
})

test.each([
  { cacheInCloud: false }, { skipCache: true }, { keys: ['topics'] }, { eventAbi: 'event Created()', onlyArgs: true },
])('excludes %j', async options => {
  serve(url => url === a ? [] : [first])
  expect(await getLogs({ ...query, ...options })).toEqual([])
  expect(attempts()).toEqual([attempt(a)])
})

test('ordinary V1 keeps the first empty', async () => {
  serve(url => url === a ? [] : [first])
  expect(await getLogsV1({ ...query, topics: [topic], keys: [] })).toEqual({ output: [] })
  expect(attempts()).toEqual([attempt(a, 100)])
})

test('uses the registered ethers provider once', async () => {
  const provider = new JsonRpcProvider(a, 57073, { staticNetwork: true })
  const send = jest.spyOn(provider, 'send').mockResolvedValue([])
  setProvider(query.chain, provider)
  await checkFill(query, [], [])
  expect(send.mock.calls).toEqual([attempt(a).slice(1)])
})

test('uses an opaque provider once without adding filter fields', async () => {
  const provider = { getLogs: jest.fn().mockResolvedValue([]) }
  setProvider(query.chain, provider as any)
  await checkFill(query, [], [])
  expect(provider.getLogs.mock.calls).toEqual([[{ address: target, topics: [topic], fromBlock: 90, toBlock: 109 }]])
})

test('leaves subclasses on ordinary dispatch even with inherited methods', async () => {
  class CustomProvider extends LlamaProvider {}
  const { rpcs, chainName, chainId } = serve(url => url === a ? [] : [first])
  setProvider(query.chain, new CustomProvider({ providers: rpcs, archivalRPCs: [], chainName, chainId }))
  await checkFill(query, [], [attempt(a)])
})

test.each(['getLogs', '_performAction'] as const)('respects a provider override of %s', async method => {
  const provider = serve(url => url === a ? [] : [first])
  const override = jest.spyOn(provider, method)
  await checkFill(query, [], [attempt(a)])
  expect(override).toHaveBeenCalledTimes(1)
})

test.each([
  ['getLogs', 'before'], ['_performAction', 'before'],
  ['getLogs', 'after'], ['_performAction', 'after'],
  [undefined, 'stock'],
] as const)('prototype %s wrapper relative to util import: %s', async (method, when) => {
  jest.replaceProperty(process, 'env', { ...process.env, SKIP_RPC_CHECK: 'true', INK_WHITELISTED_RPC: [a, b].join(',') })
  post.mockImplementation(async (url, { id }) => ({
    data: { jsonrpc: '2.0', id, result: url === a ? [] : [structuredClone(first)] },
  }))
  const listeners = new Set(process.listeners('exit'))
  try {
    await jest.isolateModulesAsync(async () => {
      const { LlamaProvider: Fresh } = require('./LlamaProvider') as typeof import('./LlamaProvider')
      let wrapper = method && when === 'before' ? jest.spyOn(Fresh.prototype, method) : undefined
      const { getLogs: read } = require('./logs') as typeof import('./logs')
      if (method && when === 'after') wrapper = jest.spyOn(Fresh.prototype, method)
      const rows = await read(query)
      if (method) expect(wrapper).toHaveBeenCalledTimes(1)
      expect({ calls: attempts(), rows }).toEqual({
        calls: method ? [attempt(a)] : [attempt(a), attempt(b)],
        rows: method ? [] : [firstLog],
      })
    })
  } finally {
    for (const listener of process.listeners('exit'))
      if (!listeners.has(listener)) process.removeListener('exit', listener)
  }
})

test.each(['success', 'fallback', 'partial', 'direct child'])('excludes indexer %s', async mode => {
  setProvider('ethereum', serve(url => url === a ? [] : [first]))
  const partial = mode === 'partial' || mode === 'direct child'
  if (mode === 'fallback') jest.mocked(axios).mockRejectedValueOnce(new Error('indexer unavailable'))
  const read = mode === 'direct child' ? getIndexerLogs : getLogs
  expect(await read({ ...query, chain: 'ethereum', fromBlock: 20, toBlock: partial ? 109 : 90 })).toEqual([])
  expect(axios).toHaveBeenCalledWith('/logs', expect.objectContaining({
    params: expect.objectContaining({ from_block: mode === 'direct child' ? 20 : 10, to_block: partial ? 50 : 100 }),
  }))
  expect(attempts()).toEqual(partial ? [attempt(a, 41)] : mode === 'fallback' ? [attempt(a, 10, 100)] : [])
})
